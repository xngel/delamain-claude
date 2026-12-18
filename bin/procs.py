"""Process and lock primitives that work on POSIX and on native Windows.

Delamain's tools were written for macOS and Linux: `fcntl.flock`, `os.killpg`, `start_new_session`, `ps -o command=`
and `/bin/sh` wrappers. This module keeps the POSIX behaviour byte for byte (each function is the call it replaces)
and gives native Windows an equivalent:

  lock_fh / unlock_fh     fcntl.flock            -> msvcrt.locking on byte 0
  pid_exists              os.kill(pid, 0)        -> OpenProcess + GetExitCodeProcess
  cmdline / all_cmdlines  ps -ww -o command=     -> NtQueryInformationProcess(ProcessCommandLineInformation)
  detached_kwargs         start_new_session=True -> CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW (+ breakaway)
  kill_group              os.killpg              -> taskkill /T /F (Windows has no catchable SIGTERM for a
                                                    detached console process: both TERM and KILL end the tree)
  stop_signals            SIGTERM/SIGHUP/SIGINT  -> the ones the platform has

A function returns None where the answer cannot be known (a process table hidden by a sandbox, an access-denied
process), exactly as the POSIX callers already treat an empty `ps`.
"""
from __future__ import annotations

import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from typing import Optional

WINDOWS = os.name == "nt"

if WINDOWS:
    import ctypes
    import msvcrt
    from ctypes import wintypes
else:
    import fcntl


# ---------------------------------------------------------------- file locks

def _fd(fh) -> int:
    return fh if isinstance(fh, int) else fh.fileno()


def _rewind(fh) -> None:
    if isinstance(fh, int):
        os.lseek(fh, 0, os.SEEK_SET)
    else:
        fh.seek(0)


def lock_fh(fh, blocking: bool = True) -> bool:
    """Exclusive lock on an open file object or descriptor. True when held; False only when blocking=False and another
    holder has it."""
    if not WINDOWS:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
            return True
        except BlockingIOError:
            if blocking:
                raise
            return False
    # msvcrt.locking locks from the current position; byte 0 is the lock whatever the file holds (a region past EOF
    # may be locked). LK_LOCK gives up after ten one-second tries, so a blocking lock is our own retry loop.
    while True:
        try:
            _rewind(fh)
            msvcrt.locking(_fd(fh), msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            if not blocking:
                return False
            time.sleep(0.05)


def unlock_fh(fh) -> None:
    if not WINDOWS:
        fcntl.flock(fh, fcntl.LOCK_UN)
        return
    try:
        _rewind(fh)
        msvcrt.locking(_fd(fh), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass  # closing the handle releases it as well


# ---------------------------------------------------------------- Windows API

if WINDOWS:
    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _ntdll = ctypes.WinDLL("ntdll")
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    STILL_ACTIVE = 259
    ERROR_ACCESS_DENIED = 5
    TH32CS_SNAPPROCESS = 0x2
    ProcessCommandLineInformation = 60

    _k32.OpenProcess.restype = wintypes.HANDLE
    _k32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _k32.CloseHandle.argtypes = (wintypes.HANDLE,)
    _k32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
    _k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    _k32.CreateToolhelp32Snapshot.argtypes = (wintypes.DWORD, wintypes.DWORD)

    class _PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                    ("szExeFile", wintypes.WCHAR * 260)]

    _k32.Process32FirstW.argtypes = (wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W))
    _k32.Process32NextW.argtypes = (wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W))

    class _UNICODE_STRING(ctypes.Structure):
        _fields_ = [("Length", ctypes.c_ushort), ("MaximumLength", ctypes.c_ushort),
                    ("Buffer", ctypes.c_void_p)]

    _ntdll.NtQueryInformationProcess.restype = ctypes.c_long
    _ntdll.NtQueryInformationProcess.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong,
                                                 ctypes.POINTER(ctypes.c_ulong))

    def _open(pid: int):
        h = _k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        return h or None, (ctypes.get_last_error() if not h else 0)

    def _win_cmdline(pid: int) -> Optional[str]:
        h, _err = _open(pid)
        if not h:
            return None
        try:
            size = ctypes.c_ulong(0)
            _ntdll.NtQueryInformationProcess(h, ProcessCommandLineInformation, None, 0, ctypes.byref(size))
            if not size.value:
                return None
            buf = ctypes.create_string_buffer(size.value)
            if _ntdll.NtQueryInformationProcess(h, ProcessCommandLineInformation, buf, size, ctypes.byref(size)) != 0:
                return None
            us = _UNICODE_STRING.from_buffer(buf)
            return ctypes.wstring_at(us.Buffer, us.Length // 2) if us.Buffer else ""
        finally:
            _k32.CloseHandle(h)

    class _FILETIME(ctypes.Structure):
        _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]

    _k32.GetProcessTimes.argtypes = (wintypes.HANDLE,) + (ctypes.POINTER(_FILETIME),) * 4

    def _win_start(pid: int) -> Optional[float]:
        h, _err = _open(pid)
        if not h:
            return None
        try:
            created, t2, t3, t4 = _FILETIME(), _FILETIME(), _FILETIME(), _FILETIME()
            if not _k32.GetProcessTimes(h, ctypes.byref(created), ctypes.byref(t2), ctypes.byref(t3), ctypes.byref(t4)):
                return None
            ticks = (created.hi << 32) | created.lo  # 100 ns since 1601-01-01 UTC
            return ticks / 1e7 - 11644473600.0
        finally:
            _k32.CloseHandle(h)

    def _win_rows() -> list:
        """(pid, ppid, exe name) of every process."""
        snap = _k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snap or snap == wintypes.HANDLE(-1).value:
            return []
        out = []
        try:
            entry = _PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(entry)
            ok = _k32.Process32FirstW(snap, ctypes.byref(entry))
            while ok:
                out.append((int(entry.th32ProcessID), int(entry.th32ParentProcessID), entry.szExeFile))
                ok = _k32.Process32NextW(snap, ctypes.byref(entry))
        finally:
            _k32.CloseHandle(snap)
        return out

    def _win_pids() -> list:
        snap = _k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if not snap or snap == wintypes.HANDLE(-1).value:
            return []
        out = []
        try:
            entry = _PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(entry)
            ok = _k32.Process32FirstW(snap, ctypes.byref(entry))
            while ok:
                out.append(int(entry.th32ProcessID))
                ok = _k32.Process32NextW(snap, ctypes.byref(entry))
        finally:
            _k32.CloseHandle(snap)
        return out


# ---------------------------------------------------------------- processes

if WINDOWS and not getattr(os.kill, "_delamain_safe", False):
    # On Windows os.kill(pid, 0) is NOT a liveness probe: any signal other than CTRL_C_EVENT / CTRL_BREAK_EVENT is
    # TerminateProcess(pid, sig), so the POSIX idiom kills the process it meant to look at (an agent, the hub's own
    # Claude session). Every module that imports this one (hubcore does) gets a probe instead.
    _os_kill = os.kill

    def _safe_kill(pid, sig):
        if sig == 0:
            alive = pid_exists(int(pid))
            if alive is False:
                raise ProcessLookupError(3, "No such process")
            if alive is None:
                raise PermissionError(1, "Operation not permitted")
            return None
        return _os_kill(pid, sig)

    _safe_kill._delamain_safe = True
    os.kill = _safe_kill

def pid_exists(pid: int) -> Optional[bool]:
    """os.kill(pid, 0): True when the process exists, False when it does not, None when it exists but may not be
    inspected (EPERM / access denied) — callers treat that as "alive, look further"."""
    if not pid:
        return False
    if not WINDOWS:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return None
        return True
    h, err = _open(pid)
    if not h:
        return None if err == ERROR_ACCESS_DENIED else False
    try:
        code = wintypes.DWORD()
        if not _k32.GetExitCodeProcess(h, ctypes.byref(code)):
            return None
        return code.value == STILL_ACTIVE
    finally:
        _k32.CloseHandle(h)


def cmdline(pid: int, timeout: float = 10) -> Optional[str]:
    """`ps -ww -o command= -p PID`: the process's command line, "" when there is no such process, None when the process
    table cannot be read (ps missing, a sandbox, an access-denied process)."""
    if WINDOWS:
        if pid_exists(pid) is False:
            return ""
        return _win_cmdline(pid)
    try:
        return subprocess.run(["ps", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True,
                              timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
        return None


def all_cmdlines(timeout: float = 10) -> str:
    """`ps -ww -A -o command=`: every command line it can read, one per line; "" when none can be read."""
    if WINDOWS:
        lines = []
        for pid in _win_pids():
            text = _win_cmdline(pid) if pid else None
            if text:
                lines.append(text.replace("\r", " ").replace("\n", " "))
        return "\n".join(lines) + ("\n" if lines else "")
    try:
        return subprocess.run(["ps", "-ww", "-A", "-o", "command="], capture_output=True, text=True,
                              timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def detached_kwargs() -> dict:
    """Popen keyword arguments that put the child in its own session / process group, so it outlives the caller."""
    if not WINDOWS:
        return {"start_new_session": True}
    flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    if _breakaway_allowed():
        flags |= subprocess.CREATE_BREAKAWAY_FROM_JOB
    return {"creationflags": flags}


_BREAKAWAY: Optional[bool] = None


def _breakaway_allowed() -> bool:
    """Whether a child may leave our job object: a host (a terminal, an IDE, an agent harness) that runs us in a
    kill-on-close job would otherwise take every detached agent down with it. A job that forbids breakaway makes
    CreateProcess fail with ERROR_ACCESS_DENIED, so this is probed once with a trivial child."""
    global _BREAKAWAY
    if _BREAKAWAY is None:
        try:
            subprocess.run([sys.executable, "-c", ""], creationflags=subprocess.CREATE_BREAKAWAY_FROM_JOB
                           | subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=30)
            _BREAKAWAY = True
        except (OSError, subprocess.SubprocessError):
            _BREAKAWAY = False
    return _BREAKAWAY


def kill_group(pgid: int, hard: bool = False) -> bool:
    """os.killpg(pgid, SIGKILL if hard else SIGTERM). False when refused (EPERM), True otherwise (delivered, or nothing
    was there). On Windows the leader's whole process tree is terminated either way (taskkill /T /F): a detached
    console process has no catchable termination signal."""
    if not WINDOWS:
        try:
            os.killpg(pgid, signal.SIGKILL if hard else signal.SIGTERM)
        except ProcessLookupError:
            pass
        except PermissionError:
            return False
        return True
    if pid_exists(pgid) is False:
        return True
    try:
        r = subprocess.run(["taskkill", "/T", "/F", "/PID", str(pgid)], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
                           creationflags=subprocess.CREATE_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        return False
    # 128: no such process (it ended between the check and the call)
    return r.returncode in (0, 128) or pid_exists(pgid) is False


class Job:
    """Native Windows: a Job Object holding a child and everything it starts, so a timeout can end all of it. Git
    Bash (msys) children do not show as Windows descendants of the shell, so `taskkill /T` misses them; a job does
    not. Closing the handle ends the job's processes too (KILL_ON_JOB_CLOSE). On POSIX every method does nothing."""

    def __init__(self, proc=None):
        self.handle = None
        if not WINDOWS:
            return
        try:
            import ctypes
            from ctypes import wintypes
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateJobObjectW.restype = wintypes.HANDLE
            k32.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
            k32.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
            k32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
            k32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
            k32.CloseHandle.argtypes = (wintypes.HANDLE,)

            class _Basic(ctypes.Structure):
                _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                            ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                            ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                            ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                            ("SchedulingClass", wintypes.DWORD)]

            class _Extended(ctypes.Structure):
                _fields_ = [("Basic", _Basic), ("Io", ctypes.c_uint64 * 6), ("ProcessMemoryLimit", ctypes.c_size_t),
                            ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                            ("PeakJobMemoryUsed", ctypes.c_size_t)]

            h = k32.CreateJobObjectW(None, None)
            if not h:
                return
            info = _Extended()
            info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            k32.SetInformationJobObject(h, 9, ctypes.byref(info), ctypes.sizeof(info))  # ExtendedLimitInformation
            self._k32, self.handle = k32, h
            if proc is not None:
                self.add(proc)
        except Exception:  # noqa: BLE001 — no job: callers fall back to kill_group
            self.handle = None

    def add(self, proc) -> bool:
        """Put a Popen child in the job (what it starts from now on follows it)."""
        if not self.handle:
            return False
        return bool(self._k32.AssignProcessToJobObject(self.handle, int(proc._handle)))

    def terminate(self) -> bool:
        if not self.handle:
            return False
        return bool(self._k32.TerminateJobObject(self.handle, 1))

    def close(self) -> None:
        if self.handle:
            self._k32.CloseHandle(self.handle)
            self.handle = None


def process_table() -> Optional[dict]:
    """{pid: command line} of every process whose command line can be read (Windows); None when none can."""
    if not WINDOWS:
        return None
    out = {}
    for pid in _win_pids():
        text = _win_cmdline(pid) if pid else None
        if text:
            out[pid] = text.replace("\r", " ").replace("\n", " ")
    return out or None


def rss_kb(pid: int) -> int:
    """Windows: the process's working set in KiB (0 when unknown); 0 elsewhere."""
    if not WINDOWS:
        return 0
    try:
        import ctypes
        from ctypes import wintypes

        class _Counters(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + [
                (n, ctypes.c_size_t) for n in ("PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage",
                                               "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage",
                                               "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage")]
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        k32.K32GetProcessMemoryInfo.argtypes = (wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD)
        k32.CloseHandle.argtypes = (wintypes.HANDLE,)
        h = k32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return 0
        try:
            c = _Counters()
            c.cb = ctypes.sizeof(c)
            return int(c.WorkingSetSize // 1024) if k32.K32GetProcessMemoryInfo(h, ctypes.byref(c), c.cb) else 0
        finally:
            k32.CloseHandle(h)
    except Exception:  # noqa: BLE001
        return 0


def start_time(pid: int) -> Optional[float]:
    """Windows: the process's creation time (epoch seconds), stable for its life; None when unknown."""
    return _win_start(pid) if WINDOWS else None


def process_rows() -> list:
    """Windows: (pid, ppid, exe name) of every process; [] elsewhere (callers use `ps`)."""
    return _win_rows() if WINDOWS else []


_SH_CACHE: list = []


def posix_shell() -> Optional[str]:
    """A POSIX shell for a command written in sh syntax. POSIX: /bin/sh. Native Windows: Git for Windows' bash —
    $CLAUDE_CODE_GIT_BASH_PATH, else the one next to `git` on PATH, else the default install — never the `bash.exe`
    of System32, which starts WSL (another machine's filesystem and tools). None when there is none."""
    if not WINDOWS:
        return "/bin/sh"
    if _SH_CACHE:
        return _SH_CACHE[0]
    import shutil
    found = []
    env = os.environ.get("CLAUDE_CODE_GIT_BASH_PATH")
    if env:
        found.append(Path(env))
    git = shutil.which("git")
    if git:
        root = Path(git).resolve().parent.parent  # <Git>\cmd\git.exe or <Git>\bin\git.exe or <Git>\mingw64\bin
        found += [root / "bin" / "bash.exe", root.parent / "bin" / "bash.exe", root / "usr" / "bin" / "bash.exe"]
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramW6432"), os.environ.get("LOCALAPPDATA")):
        if base:
            found += [Path(base) / "Git" / "bin" / "bash.exe", Path(base) / "Programs" / "Git" / "bin" / "bash.exe"]
    system32 = Path(os.environ.get("SystemRoot") or "C:\\Windows").resolve() / "System32"
    for cand in found:
        try:
            if cand.is_file() and cand.resolve().parent != system32:
                _SH_CACHE.append(str(cand))
                return str(cand)
        except OSError:
            continue
    _SH_CACHE.append(None)
    return None


def shell_argv(command: str) -> list:
    """argv running `command` (sh syntax) through posix_shell(); on Windows without Git Bash through cmd.exe, which
    reads simple commands (`exit 0`, `python x.py`, `a && b`) the same way."""
    sh = posix_shell()
    if sh:
        return [sh, "-c", command]
    return [os.environ.get("ComSpec") or "cmd.exe", "/d", "/s", "/c", command]


def stop_signals() -> tuple:
    """SIGTERM, SIGHUP, SIGINT — those this platform defines (Windows has no SIGHUP)."""
    return tuple(getattr(signal, n) for n in ("SIGTERM", "SIGHUP", "SIGINT") if hasattr(signal, n))


def python_argv(script) -> list:
    """How to run one of Delamain's own extensionless Python tools: directly on POSIX (its shebang), through this
    interpreter on Windows (CreateProcess runs .exe/.bat/.cmd only)."""
    return [sys.executable, str(script)] if WINDOWS else [str(script)]
