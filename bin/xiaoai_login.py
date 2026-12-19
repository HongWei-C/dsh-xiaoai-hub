#!/usr/bin/env python3
"""登小米账号并把 micoapi token 写到本插件的本地运行目录。

用法（在能访问小米云的终端里，用你环境里的 Python）：
python ./plugin/dsh-xiaoai-hub/bin/xiaoai_login.py

密码用 getpass 隐藏输入；优先读环境变量 MI_USER / MI_PASS。
只写 token 文件和打印设备名，不打印密码、serviceToken、passToken。
"""
from __future__ import annotations

import argparse
import asyncio
import getpass
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]  # plugin/dsh-xiaoai-hub
WORKSPACE = HERE.parents[1]  # DafeiYu
sys.path.insert(0, str(HERE / "vendor"))

from miservice import MiAccount, MiIOService, MiNAService  # noqa: E402

SPEAKER_HARDWARE = {
    "LX01", "LX04", "LX05", "LX05A", "LX5A", "LX06", "LX07", "LX08",
    "L05B", "L05C", "L06", "L06A", "L07A", "L09A", "L15A", "L17A",
    "S12", "S12A", "X08A", "X08C", "X08E", "X10A", "X6A", "X4B", "X8F",
    "OH2", "OH2P",
}


async def run(args: argparse.Namespace) -> int:
    token_path = Path(args.token).expanduser()
    token_path.parent.mkdir(parents=True, exist_ok=True)

    user = os.environ.get("MI_USER") or input("小米账号（手机号 / 邮箱 / 小米 ID）: ").strip()
    password = os.environ.get("MI_PASS") or getpass.getpass("小米账号密码（不会显示）: ")
    if not user or not password:
        print("账号或密码为空，取消。")
        return 2

    try:
        import aiohttp
    except ImportError:
        print("缺少 aiohttp。请在当前 Python 里运行 python -m pip install -r requirements.txt，或把 XIAOAI_PYTHON / config.pythonPath 指向已安装依赖的 Python。")
        return 2

    async with aiohttp.ClientSession() as session:
        account = MiAccount(session, user, password, str(token_path))
        ok = await account.login("micoapi")
        if not ok or not account.token:
            print("登录失败。可能原因：账号/密码不对、需要短信或手机确认、触发了小米风控。")
            err = getattr(account, "_login_error", None)
            if err:
                # 去掉可能含账号的细节，只保留一句可读错误。
                print("小米返回：" + str(err)[:240])
            return 1

        # 只保存登录用的账号名用于界面显示（不保存密码）；后续 xiaomiio 登录仍会沿用同一 token。
        account.token["username"] = user[:80]
        await account.token_store.save_token(account.token)
        print("登录成功，token 已保存到：" + str(token_path))
        try:
            service = MiNAService(account)
            devices = await service.device_list()
            speakers = [d for d in (devices or []) if str(d.get("hardware", "")).upper() in SPEAKER_HARDWARE]
            print(f"找到 {len(speakers)} 台小爱音箱：")
            for d in speakers:
                print(f"  - {d.get('name') or d.get('alias') or '小爱音箱'}  [{d.get('hardware')}]  {d.get('alias') or ''}")
            if not speakers:
                print("  （没发现已知型号的小爱音箱；检查小米账号是否绑定了音箱）")
        except Exception as e:  # 不影响 token；Node 端会自己重新取设备列表
            print("token 已保存，但读取设备列表失败：" + str(e)[:160])

        # 顺便申请 xiaomiio（MiIO/MIoT 云）登录态，供后续读全屋设备清单/执行层使用。
        # 失败不影响上面已经保存的 micoapi token（小爱输入仍可用）。
        try:
            io_ok = await account.login("xiaomiio")
            if not io_ok:
                print("xiaomiio 登录失败：这一轮只拿到小爱输入用的 token，账号设备清单还没取到。")
            else:
                print("已登录 xiaomiio（MiIO/MIoT 云）。")
                io_service = MiIOService(account)
                raw_devices = await io_service.device_list("full")
                inventory = []
                for d in raw_devices or []:
                    inventory.append({
                        "did": str(d.get("did", "")),
                        "name": str(d.get("name", "")),
                        "model": str(d.get("model", "")),
                        "isOnline": d.get("isOnline"),
                    })
                inventory_path = token_path.parent / "xiaomi-devices.json"
                inventory_path.write_text(
                    json.dumps({"count": len(inventory), "devices": inventory}, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
                print(f"账号下共查到 {len(inventory)} 台设备，已写入 {inventory_path}（不含设备 token）。")
                homes = await io_service.home_list("full")
                room_list = []
                for h in homes or []:
                    for r in h.get("roomlist") or []:
                        room_list.append({
                            "roomId": str(r.get("id", "")),
                            "room": str(r.get("name") or "未命名房间"),
                            "home": str(h.get("name") or ""),
                            "dids": [str(x) for x in (r.get("dids") or [])],
                        })
                rooms_path = token_path.parent / "xiaomi-rooms.json"
                rooms_path.write_text(
                    json.dumps({"rooms": room_list}, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
                print(f"房间映射 {len(room_list)} 个，已写入 {rooms_path}。")
                print("设备名 / 型号（空调、电视候选）：")
                shown = 0
                for d in inventory:
                    hay = (d["name"] + " " + d["model"]).lower()
                    if any(k in hay for k in ("空调", "aircondition", "电视", "television", "tv.")):
                        print(f"  - {d['name']}  [{d['model']}]  did={d['did']}  online={d['isOnline']}")
                        shown += 1
                if not shown:
                    print("  （没有按名称/型号找到明显的空调或电视；完整清单已写入文件）")
        except Exception as e:
            print("xiaomiio 登录或读取全屋设备失败（micoapi token 已保存）：" + str(e)[:200])
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="登录小米账号，供 dsh-xiaoai-hub 读取小爱音箱输入")
    parser.add_argument(
        "--token",
        default=os.environ.get("XIAOAI_TOKEN_PATH")
        or str(WORKSPACE / "products" / "tmp" / "xiaoai-home" / "mi.token"),
        help="token 文件路径",
    )
    args = parser.parse_args()
    try:
        return asyncio.run(run(args))
    except KeyboardInterrupt:
        print("\n已取消。")
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
