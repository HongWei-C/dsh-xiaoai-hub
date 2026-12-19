#!/usr/bin/env python3
"""小米账号扫码登录（界面二维码）。

只向 stdout 写 JSON-lines 事件：
  {"type":"qr","dataUrl":"data:image/png;base64,...","expiresAt":<ms>}
  {"type":"progress","stage":"exchanging"|"syncing"}
  {"type":"done","speakers":N,"devices":N,"rooms":N}
  {"type":"error","code":"qr_expired"|"cancelled"|"...","message":"..."}

扫码由手机米家 App 完成；不经过插件输入账号密码。成功后同时取
micoapi（小爱输入）和 xiaomiio（全屋设备）的 serviceToken，写临时 token
与设备/房间清单，由 Host 搬进 DSH credentials。二维码图片、token、passToken
都不打印到 stderr，也不写日志。
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import os
import secrets
import sys
import time
from pathlib import Path
from urllib.parse import quote

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE / "vendor"))
sys.dont_write_bytecode = True

ACCOUNT = "https://account.xiaomi.com"
SERVICE_LOGIN = ACCOUNT + "/pass/serviceLogin"
LONG_POLL = ACCOUNT + "/longPolling/loginUrl"
UA = (
    "APP/com.xiaomi.mihome APPV/11.3.203 iosPassportSDK/4.2.50 iOS/26.3.1 "
    "MK/aVBob25lMTcsMg== DEVT/aVBob25l DEVS/aU9T BRA/QXBwbGU= L/zh_CN"
)

SPEAKER_HARDWARE = {
    "LX01", "LX04", "LX05", "LX05A", "LX5A", "LX06", "LX07", "LX08",
    "L05B", "L05C", "L06", "L06A", "L07A", "L09A", "L15A", "L17A",
    "S12", "S12A", "X08A", "X08C", "X08E", "X10A", "X6A", "X4B", "X8F",
    "OH2", "OH2P",
}


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def parse_mi_json(text: str) -> dict:
    value = str(text or "").strip()
    if value.startswith("&&&START&&&"):
        value = value[len("&&&START&&&"):]
    data = json.loads(value)
    if not isinstance(data, dict):
        raise ValueError("响应不是对象")
    return data


def jar_values(session) -> dict:
    return {cookie.key: cookie.value for cookie in session.cookie_jar}


class QrExpired(Exception):
    pass


async def main(token_path: Path) -> int:
    try:
        import aiohttp
        from yarl import URL
        from miservice import MiAccount, MiIOService, MiNAService
    except Exception:
        emit({"type": "error", "code": "dependency", "message": "扫码登录依赖不可用，请在 XIAOAI_PYTHON / config.pythonPath 指定的 Python 里安装 requirements.txt 的依赖（aiohttp、yarl）。"})
        return 2

    stage = "init"
    try:
        timeout = aiohttp.ClientTimeout(total=20)
        async with aiohttp.ClientSession(headers={"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9"}) as session:
            # 先向 passport 发起普通 serviceLogin，拿到 loginUrl 所需的参数。
            async with session.get(SERVICE_LOGIN, params={"sid": "passport", "_json": "true"}, timeout=timeout) as response:
                auth = parse_mi_json(await response.text())
            if not auth.get("qs") or not auth.get("_sign"):
                raise RuntimeError("无法发起小米账号登录")
            params = {
                "sid": auth.get("sid") or "passport",
                "serviceParam": auth.get("serviceParam", ""),
                "qs": auth.get("qs", ""),
                "callback": auth.get("callback", "https://sts.api.io.mi.com/sts"),
                "_sign": auth.get("_sign", ""),
                "_json": "false",
                "_qrsize": "480",
                "_locale": "zh_CN",
            }
            stage = "qr_create"
            async with session.get(LONG_POLL, params=params, timeout=timeout) as response:
                if response.status != 200:
                    raise RuntimeError("无法生成登录二维码")
                data = parse_mi_json(await response.text())
            qr_url = data.get("qr")
            poll_url = data.get("lp")
            lifetime = float(data.get("timeout") or 120)
            if not qr_url or not poll_url:
                raise RuntimeError("无法生成登录二维码")
            async with session.get(qr_url, timeout=timeout) as response:
                if response.status != 200:
                    raise RuntimeError("无法读取登录二维码图片")
                image = await response.read()
                content_type = (response.headers.get("Content-Type") or "image/png").split(";")[0].strip()
            if not image:
                raise RuntimeError("登录二维码图片为空")
            emit({
                "type": "qr",
                "dataUrl": "data:" + content_type + ";base64," + base64.b64encode(image).decode("ascii"),
                "expiresAt": int((time.time() + lifetime) * 1000),
            })

            # 长轮询等待手机米家 App 扫码并确认。
            stage = "waiting"
            deadline = time.monotonic() + lifetime
            logged = None
            while time.monotonic() < deadline:
                remaining = max(1.0, deadline - time.monotonic())
                try:
                    async with session.get(poll_url, timeout=aiohttp.ClientTimeout(total=min(15.0, remaining + 1.0))) as response:
                        raw = await response.text()
                        if response.status != 200:
                            continue
                        try:
                            payload = parse_mi_json(raw)
                        except Exception:
                            continue
                        if payload.get("userId") or payload.get("passToken"):
                            logged = payload
                            break
                        if payload.get("code") not in (None, 0):
                            raise QrExpired()
                except asyncio.TimeoutError:
                    continue
                except aiohttp.ClientError:
                    await asyncio.sleep(0.5)
                    continue
            if logged is None:
                raise QrExpired()

            cookies = jar_values(session)
            user_id = str(logged.get("userId") or cookies.get("userId") or "")
            pass_token = str(logged.get("passToken") or cookies.get("passToken") or "")
            device_id = str(cookies.get("deviceId") or "").strip() or secrets.token_hex(8).upper()
            if not user_id or not pass_token:
                raise RuntimeError("扫码登录成功但缺少会话凭据")

            stage = "exchanging"
            emit({"type": "progress", "stage": "exchanging"})
            auth_cookies = {"deviceId": device_id, "passToken": pass_token, "userId": user_id}

            async def service_token(sid: str) -> list[str]:
                session.cookie_jar.clear()
                session.cookie_jar.update_cookies(auth_cookies, response_url=URL(ACCOUNT))
                async with session.get(SERVICE_LOGIN, params={"sid": sid, "_json": "true"}, timeout=timeout) as response:
                    data = parse_mi_json(await response.text())
                nonce = data.get("nonce")
                ssecurity = data.get("ssecurity")
                location = data.get("location")
                if not nonce or not ssecurity or not location:
                    raise RuntimeError("无法为 " + sid + " 申请服务授权")
                signature = base64.b64encode(hashlib.sha1(f"nonce={nonce}&{ssecurity}".encode()).digest()).decode()
                separator = "&" if "?" in location else "?"
                async with session.get(f"{location}{separator}clientSign={quote(signature)}", timeout=timeout) as response:
                    await response.read()
                    token_cookie = response.cookies.get("serviceToken")
                    service_token_value = token_cookie.value if token_cookie else ""
                    if not service_token_value:
                        for cookie in session.cookie_jar:
                            if cookie.key == "serviceToken":
                                service_token_value = cookie.value
                                break
                if not service_token_value:
                    raise RuntimeError("无法取得 " + sid + " 服务授权")
                return [ssecurity, service_token_value]

            micoapi = await service_token("micoapi")
            xiaomiio = await service_token("xiaomiio")
            token = {
                "deviceId": device_id,
                "userId": user_id,
                "passToken": pass_token,
                "username": "小米账号" + user_id,
                "micoapi": micoapi,
                "xiaomiio": xiaomiio,
            }
            token_path.parent.mkdir(parents=True, exist_ok=True)
            token_path.write_text(json.dumps(token, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            try:
                os.chmod(token_path, 0o600)
            except OSError:
                pass

            # 与密码登录保持同一 token/清单格式：拉设备、房间、音响。
            stage = "syncing"
            emit({"type": "progress", "stage": "syncing"})
            session.cookie_jar.clear()
            account = MiAccount(session, "", "", str(token_path))
            account.token = token
            service = MiIOService(account)
            devices = await service.device_list("full")
            inventory = []
            for device in devices or []:
                inventory.append({
                    "did": str(device.get("did", "")),
                    "name": str(device.get("name", "")),
                    "model": str(device.get("model", "")),
                    "isOnline": device.get("isOnline"),
                })
            (token_path.parent / "xiaomi-devices.json").write_text(
                json.dumps({"count": len(inventory), "devices": inventory}, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            homes = await service.home_list("full")
            room_list = []
            for home in homes or []:
                for room in home.get("roomlist") or []:
                    room_list.append({
                        "roomId": str(room.get("id", "")),
                        "room": str(room.get("name") or "未命名房间"),
                        "home": str(home.get("name") or ""),
                        "dids": [str(x) for x in (room.get("dids") or [])],
                    })
            (token_path.parent / "xiaomi-rooms.json").write_text(
                json.dumps({"rooms": room_list}, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            speakers = 0
            try:
                mina_devices = await MiNAService(account).device_list()
                speakers = sum(1 for d in (mina_devices or []) if str(d.get("hardware", "")).upper() in SPEAKER_HARDWARE)
            except Exception:
                speakers = 0
            emit({"type": "done", "speakers": speakers, "devices": len(inventory), "rooms": len(room_list)})
            return 0
    except QrExpired:
        emit({"type": "error", "code": "qr_expired", "message": "二维码已过期，请重新生成。"})
        return 1
    except asyncio.TimeoutError:
        emit({"type": "error", "code": "timeout", "message": "扫码登录请求超时，请重试。"})
        return 1
    except Exception:
        if stage == "waiting":
            message = "扫码登录失败或已取消，请重新生成二维码。"
        elif stage == "exchanging":
            message = "扫码成功，但获取小爱/全屋设备授权失败，请重试。"
        elif stage == "syncing":
            message = "扫码成功并已取得授权，但同步设备清单失败，请重试。"
        else:
            message = "无法生成登录二维码，请检查网络后重试。"
        emit({"type": "error", "code": "qr_failed", "message": message})
        return 1


def cli() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--token", required=True)
    args = parser.parse_args()
    try:
        return asyncio.run(main(Path(args.token)))
    except KeyboardInterrupt:
        emit({"type": "error", "code": "cancelled", "message": "登录已取消。"})
        return 130


if __name__ == "__main__":
    raise SystemExit(cli())
