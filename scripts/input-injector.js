/**
 * input-injector.js — Sends text input to an external terminal process
 * by attaching to its console and writing key events via WriteConsoleInput.
 * Ported from ClaudeCount's inputInjector.js.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PS_SCRIPT = `
param(
    [Parameter(Mandatory)][int]$TargetPid,
    [Parameter(Mandatory)][string]$TextBase64
)

Add-Type @"
using System;
using System.Runtime.InteropServices;

public class ConsoleInjector {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FreeConsole();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AttachConsole(int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool WriteConsoleInput(
        IntPtr hInput, INPUT_RECORD[] buf, int len, ref int written);

    public const int STD_INPUT_HANDLE = -10;

    [StructLayout(LayoutKind.Explicit, Size = 20)]
    public struct INPUT_RECORD {
        [FieldOffset(0)] public short EventType;
        [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct KEY_EVENT_RECORD {
        public int bKeyDown;
        public short wRepeatCount;
        public short wVirtualKeyCode;
        public short wVirtualScanCode;
        public char UnicodeChar;
        public int dwControlKeyState;
    }

    public static string SendText(int pid, string text) {
        FreeConsole();
        if (AttachConsole(pid) == false) {
            return "FAILED:attach_" + Marshal.GetLastWin32Error();
        }

        IntPtr h = GetStdHandle(STD_INPUT_HANDLE);
        if (h == IntPtr.Zero || h == new IntPtr(-1)) {
            FreeConsole();
            return "FAILED:handle";
        }

        foreach (char c in text) {
            INPUT_RECORD[] recs = new INPUT_RECORD[2];
            recs[0].EventType = 1;
            recs[0].KeyEvent.bKeyDown = 1;
            recs[0].KeyEvent.wRepeatCount = 1;
            recs[0].KeyEvent.UnicodeChar = c;

            recs[1].EventType = 1;
            recs[1].KeyEvent.bKeyDown = 0;
            recs[1].KeyEvent.wRepeatCount = 1;
            recs[1].KeyEvent.UnicodeChar = c;

            int w = 0;
            WriteConsoleInput(h, recs, 2, ref w);
        }

        INPUT_RECORD[] enter = new INPUT_RECORD[2];
        enter[0].EventType = 1;
        enter[0].KeyEvent.bKeyDown = 1;
        enter[0].KeyEvent.wRepeatCount = 1;
        enter[0].KeyEvent.UnicodeChar = (char)13;
        enter[0].KeyEvent.wVirtualKeyCode = 0x0D;

        enter[1].EventType = 1;
        enter[1].KeyEvent.bKeyDown = 0;
        enter[1].KeyEvent.wRepeatCount = 1;
        enter[1].KeyEvent.UnicodeChar = (char)13;
        enter[1].KeyEvent.wVirtualKeyCode = 0x0D;

        int ew = 0;
        WriteConsoleInput(h, enter, 2, ref ew);

        FreeConsole();
        return "OK";
    }
}
"@

try {
    $textBytes = [System.Convert]::FromBase64String($TextBase64)
    $text = [System.Text.Encoding]::UTF8.GetString($textBytes)
} catch {
    Write-Output "FAILED:decode"
    exit 1
}

$result = [ConsoleInjector]::SendText($TargetPid, $text)
Write-Output $result
`;

let scriptPath = null;

function ensureScript() {
  if (scriptPath && fs.existsSync(scriptPath)) return scriptPath;
  const tmpDir = path.join(os.tmpdir(), 'lumina-claude');
  fs.mkdirSync(tmpDir, { recursive: true });
  scriptPath = path.join(tmpDir, 'inject-input.ps1');
  fs.writeFileSync(scriptPath, PS_SCRIPT, 'utf8');
  return scriptPath;
}

function sendInputToProcess(pid, text) {
  return new Promise((resolve) => {
    if (!text) { resolve({ ok: false, error: 'Empty text' }); return; }
    const psFile = ensureScript();
    const textBase64 = Buffer.from(text, 'utf8').toString('base64');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', psFile, '-TargetPid', String(pid), '-TextBase64', textBase64],
      { timeout: 15_000, windowsHide: true },
      (error, stdout) => {
        if (error) { resolve({ ok: false, error: error.message }); return; }
        const result = (stdout || '').trim();
        if (result === 'OK') {
          resolve({ ok: true });
        } else {
          const reason = result.startsWith('FAILED:') ? result.slice(7) : result || 'unknown';
          resolve({ ok: false, error: `Could not send input: ${reason}` });
        }
      }
    );
  });
}

module.exports = { sendInputToProcess };
