#!/usr/bin/env python3
"""界面登录用的 JSON-lines 登录子进程。

父进程（DSH Host）通过 stdin 发送一行凭据或验证码；这个脚本只通过 stdout
回答结构化结果。密码只活在本次子进程内存里，进程退出即消失，不落盘。

事件（每行一个 JSON）：
  {"type":"progress","stage":"authenticating"|"xiaomiio"|"syncing"}
  {"type":"otp_required","method":"Phone"|"Email"}
  {"type":"done","speakers":N,"devices":N,"rooms":N}
  {"type":"error","code":"...", "message":"..."}
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE / "vendor"))
sys.dont_write_bytecode = True

SPEAKER_HARDWARE = {
    "LX01", "LX04", "LX05", "LX05A", "LX5A", "LX06", "LX07", "LX08",
    "L05B", "L05C", "L06", "L06A", "L07A", "L09A", "L15A", "L17A",
    "S12", "S12A", "X08A", "X08C", "X08E", "X10A", "X6A", "X4B", "X8F",
    "OH2", "OH2P",
}


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def classify_login_failure(err: str, otp_requested: bool) -> tuple[str, str]:
    """把小米登录错误映射成面向用户的提示，避免把 70016「登录验证失败」误报成验证码错误。"""
    text = str(err or "")
    lower = text.lower()
    if "rate" in lower or "70022" in text:
        return "rate_limited", "小米登录触发了频率限制，请稍后再试。"
    if otp_requested and ("otp verification failed" in lower or "验证码" in text):
        return "otp_failed", "验证码不正确或验证已过期，请重试。"
    if "70016" in text or "login auth failed" in lower:
        return "login_failed", "账号或密码不正确，或小米要求先完成安全验证。请检查后重试。"
    return "login_failed", "登录失败：请检查账号、密码，或按小米提示完成安全验证。"


async def read_message() -> dict | None:
    line = await asyncio.to_thread(sys.stdin.readline)
    if not line:
        return None
    try:
        return json.loads(line)
    except ValueError:
        return None


async def main(token_path: Path) -> int:
    message = await read_message()
    if not message:
        emit({"type": "error", "code": "cancelled", "message": "登录已取消。"})
        return 2
    username = str(message.get("username") or "").strip()
    password = str(message.get("password") or "")
    if not username or not password:
        emit({"type": "error", "code": "missing", "message": "账号或密码为空。"})
        return 2

    try:
        import aiohttp
        from miservice import MiAccount, MiIOService, MiNAService
    except Exception:
        emit({"type": "error", "code": "dependency", "message": "登录依赖不可用，请在 XIAOAI_PYTHON / config.pythonPath 指定的 Python 里安装 requirements.txt 的依赖（aiohttp、yarl）。"})
        return 2

    otp_requested = False

    async def otp_callback(method: str) -> str:
        nonlocal otp_requested
        otp_requested = True
        emit({"type": "otp_required", "method": "Email" if method == "Email" else "Phone"})
        while True:
            answer = await read_message()
            if not answer:
                raise RuntimeError("登录已取消。")
            if answer.get("type") == "cancel":
                raise RuntimeError("登录已取消。")
            if answer.get("type") == "otp":
                code = str(answer.get("code") or "").strip()
                if code:
                    return code

    token_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        async with aiohttp.ClientSession() as session:
            account = MiAccount(session, username, password, str(token_path), otp_callback=otp_callback)
            emit({"type": "progress", "stage": "authenticating"})
            ok = await account.login("micoapi")
            if not ok:
                err = str(getattr(account, "_login_error", "") or "")
                # 小米密码错误(code 70016)的原始 desc 是「登录验证失败」，不是验证码错误。
                # 只有确实进入过 OTP 回调，且错误来自 OTP 验证步骤，才提示验证码问题。
                code, message = classify_login_failure(err, otp_requested)
                emit({"type": "error", "code": code, "message": message})
                return 1

            emit({"type": "progress", "stage": "xiaomiio"})
            io_ok = await account.login("xiaomiio")
            if not io_ok:
                emit({"type": "error", "code": "xiaomiio_failed", "message": "小爱登录成功，但小米设备的全屋清单授权失败。请稍后重试。"})
                return 1

            emit({"type": "progress", "stage": "syncing"})
            service = MiIOService(account)
            devices = await service.device_list("full")
            inventory = []
            for d in devices or []:
                inventory.append({
                    "did": str(d.get("did", "")),
                    "name": str(d.get("name", "")),
                    "model": str(d.get("model", "")),
                    "isOnline": d.get("isOnline"),
                    "room": None,
                })
            (token_path.parent / "xiaomi-devices.json").write_text(
                json.dumps({"count": len(inventory), "devices": inventory}, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

            homes = await service.home_list("full")
            room_list = []
            for h in homes or []:
                for r in h.get("roomlist") or []:
                    room_list.append({
                        "roomId": str(r.get("id", "")),
                        "room": str(r.get("name") or "未命名房间"),
                        "home": str(h.get("name") or ""),
                        "dids": [str(x) for x in (r.get("dids") or [])],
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
    except Exception as e:
        # 不要把可能带账号标识的原始异常直接送到浏览器。
        text = str(e)
        if "取消" in text:
            emit({"type": "error", "code": "cancelled", "message": "登录已取消。"})
        else:
            emit({"type": "error", "code": "unexpected", "message": "登录过程中出现异常，请重试或查看终端说明。"})
        return 1


def cli() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--token", required=True)
    args = parser.parse_args()
    try:
        return asyncio.run(main(Path(args.token)))
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(cli())
