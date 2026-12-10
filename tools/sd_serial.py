#!/usr/bin/env python3
"""
USB Serial File Manager for ESP32 Outdoor Tracker (/sdcard/logs & /sdcard/routes).

Examples:
  python tools/sd_serial.py ls logs
  python tools/sd_serial.py ls routes
  python tools/sd_serial.py pull /sdcard/logs logs
  python tools/sd_serial.py get /sdcard/logs/HIKING_20261122_030011.csv logs/
  python tools/sd_serial.py push tools/demo_bavi_summit.bin /sdcard/routes/demo.bin
  python tools/sd_serial.py rm /sdcard/logs/old.csv
"""

import argparse
import base64
import os
import sys
import time
import zlib

import serial
import serial.tools.list_ports


def find_esp_port(preferred=None):
    if preferred:
        return preferred
    for p in serial.tools.list_ports.comports():
        hwid = (p.hwid or "").upper()
        if "303A:" in hwid:
            return p.device
    raise RuntimeError("No ESP32 USB Serial (VID:303A) found. Pass --port COMx.")


def open_port(port, baud=115200):
    s = serial.Serial(port, baud, timeout=0.5)
    s.dtr = True
    s.rts = False
    time.sleep(0.15)
    s.reset_input_buffer()
    # Verify device responds to AT+PING
    for _ in range(6):
        s.write(b"AT+PING\n")
        deadline = time.time() + 1.5
        while time.time() < deadline:
            line = s.readline().decode("utf-8", "replace").strip()
            if line.startswith("@PONG "):
                return s
    s.close()
    raise RuntimeError(f"Device on {port} did not respond to AT+PING.")


def cmd_ls(s, remote_dir):
    if remote_dir in ("logs", "routes"):
        remote_dir = f"/sdcard/{remote_dir}"
    s.reset_input_buffer()
    s.write(f"AT+LS {remote_dir}\n".encode("utf-8"))
    files = []
    in_list = False
    deadline = time.time() + 5.0
    while time.time() < deadline:
        line = s.readline().decode("utf-8", "replace").strip()
        if not line:
            continue
        if line.startswith("@ERR "):
            raise RuntimeError(line)
        if line.startswith("@LS_BEGIN"):
            in_list = True
        elif line == "@LS_END":
            break
        elif in_list and line.startswith("@FILE "):
            parts = line.split()
            if len(parts) >= 4:
                files.append((parts[1], int(parts[2]), int(parts[3])))
    return files


def cmd_get(s, remote_path, local_path):
    s.reset_input_buffer()
    s.write(f"AT+GET {remote_path}\n".encode("utf-8"))
    expected_sz = None
    expected_crc = None
    chunks = []
    deadline = time.time() + 10.0
    while time.time() < deadline:
        line = s.readline().decode("utf-8", "replace").strip()
        if not line:
            continue
        if line.startswith("@ERR "):
            raise RuntimeError(line)
        if line.startswith("@GET_BEGIN "):
            parts = line.split()
            expected_sz = int(parts[1])
            expected_crc = int(parts[2], 16)
            deadline = time.time() + max(15.0, expected_sz / 2000.0)
        elif line.startswith("@DATA "):
            chunks.append(base64.b64decode(line[6:]))
            deadline = time.time() + 5.0
        elif line == "@GET_END":
            break
    if expected_sz is None:
        raise RuntimeError("Missing @GET_BEGIN")
    data = b"".join(chunks)
    actual_crc = zlib.crc32(data) & 0xFFFFFFFF
    if len(data) != expected_sz or actual_crc != expected_crc:
        raise RuntimeError(
            f"Integrity mismatch: size {len(data)}/{expected_sz}, crc {actual_crc:08X}/{expected_crc:08X}"
        )
    if os.path.isdir(local_path):
        local_path = os.path.join(local_path, os.path.basename(remote_path))
    os.makedirs(os.path.dirname(os.path.abspath(local_path)), exist_ok=True)
    with open(local_path, "wb") as f:
        f.write(data)
    return local_path, len(data)


def cmd_push(s, local_path, remote_path):
    with open(local_path, "rb") as f:
        data = f.read()
    crc = zlib.crc32(data) & 0xFFFFFFFF
    s.reset_input_buffer()
    s.write(f"AT+PUT {remote_path} {len(data)} {crc:08X}\n".encode("utf-8"))
    deadline = time.time() + 5.0
    ready = False
    while time.time() < deadline:
        line = s.readline().decode("utf-8", "replace").strip()
        if line == "@PUT_READY":
            ready = True
            break
        if line.startswith("@ERR "):
            raise RuntimeError(line)
    if not ready:
        raise RuntimeError("Timeout waiting for @PUT_READY")

    for off in range(0, len(data), 42):
        b64 = base64.b64encode(data[off : off + 42]).decode("ascii")
        s.write(f"@DATA {b64}\n".encode("ascii"))
        ack_deadline = time.time() + 5.0
        while time.time() < ack_deadline:
            line = s.readline().decode("utf-8", "replace").strip()
            if line == "@ACK":
                break
            if line.startswith("@ERR "):
                raise RuntimeError(line)
        else:
            raise RuntimeError("Timeout waiting for @ACK")

    s.write(b"@PUT_DONE\n")
    done_deadline = time.time() + 5.0
    while time.time() < done_deadline:
        line = s.readline().decode("utf-8", "replace").strip()
        if line.startswith("@OK "):
            return len(data)
        if line.startswith("@ERR "):
            raise RuntimeError(line)
    raise RuntimeError("Timeout waiting for @OK")


def cmd_rm(s, remote_path):
    s.reset_input_buffer()
    s.write(f"AT+DEL {remote_path}\n".encode("utf-8"))
    deadline = time.time() + 5.0
    while time.time() < deadline:
        line = s.readline().decode("utf-8", "replace").strip()
        if line == "@OK":
            return True
        if line.startswith("@ERR "):
            raise RuntimeError(line)
    raise RuntimeError("Timeout waiting for @OK")


def main():
    ap = argparse.ArgumentParser(description="ESP32 Outdoor Tracker Serial SD Manager")
    ap.add_argument("--port", help="Serial port (e.g. COM8)")
    ap.add_argument("--baud", type=int, default=115200)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_ls = sub.add_parser("ls", help="List files in /sdcard/logs or /sdcard/routes")
    p_ls.add_argument("dir", nargs="?", default="/sdcard/logs")

    p_get = sub.add_parser("get", help="Download a single file")
    p_get.add_argument("remote")
    p_get.add_argument("local", nargs="?", default=".")

    p_pull = sub.add_parser("pull", help="Download all files from a remote dir")
    p_pull.add_argument("remote_dir", nargs="?", default="/sdcard/logs")
    p_pull.add_argument("local_dir", nargs="?", default="logs")
    p_pull.add_argument("--skip-existing", action="store_true")

    p_push = sub.add_parser("push", help="Upload a file to SD card")
    p_push.add_argument("local")
    p_push.add_argument("remote", nargs="?")

    p_rm = sub.add_parser("rm", help="Delete a file on SD card")
    p_rm.add_argument("remote")

    args = ap.parse_args()
    port = find_esp_port(args.port)
    s = open_port(port, args.baud)
    try:
        if args.cmd == "ls":
            files = cmd_ls(s, args.dir)
            for name, sz, mtime in sorted(files):
                print(f"{name:36s}  {sz:9d} B  mtime={mtime}")
            print(f"Total: {len(files)} file(s)")
        elif args.cmd == "get":
            out, sz = cmd_get(s, args.remote, args.local)
            print(f"Downloaded {out} ({sz} bytes)")
        elif args.cmd == "pull":
            rdir = f"/sdcard/{args.remote_dir}" if args.remote_dir in ("logs", "routes") else args.remote_dir
            files = cmd_ls(s, rdir)
            os.makedirs(args.local_dir, exist_ok=True)
            for name, sz, _ in sorted(files):
                dst = os.path.join(args.local_dir, name)
                if args.skip_existing and os.path.isfile(dst) and os.path.getsize(dst) == sz:
                    print(f"Skip {name} ({sz} B)")
                    continue
                _, got = cmd_get(s, f"{rdir}/{name}", dst)
                print(f"Pulled {name} -> {dst} ({got} B)")
        elif args.cmd == "push":
            rpath = args.remote or f"/sdcard/routes/{os.path.basename(args.local)}"
            sz = cmd_push(s, args.local, rpath)
            print(f"Uploaded {args.local} -> {rpath} ({sz} bytes)")
        elif args.cmd == "rm":
            cmd_rm(s, args.remote)
            print(f"Deleted {args.remote}")
    finally:
        s.close()


if __name__ == "__main__":
    main()
