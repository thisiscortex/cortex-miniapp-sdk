// Native executable fixtures: a shebang script is not an .exe on Windows.
// The tiny launcher inherits stdin/stdout/stderr and preserves argv. It is
// test-only; no production resolver or shell/security policy is relaxed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function writeCliExecutable(executable, source, runtime = process.execPath) {
  if (process.platform !== 'win32') {
    fs.writeFileSync(executable, source, { mode: 0o755 });
    return;
  }
  const script = `${executable}.cjs`;
  const csharp = `${executable}.cs`;
  fs.writeFileSync(script, source);
  const literal = value => '@"' + value.replaceAll('"', '""') + '"';
  fs.writeFileSync(csharp, `using System;
using System.Diagnostics;
using System.Text;
class Fixture {
  static string Quote(string value) {
    var result = new StringBuilder("\\\"");
    int slashes = 0;
    foreach (char c in value) {
      if (c == '\\\\') { slashes++; continue; }
      if (c == '\\"') { result.Append('\\\\', slashes * 2 + 1); result.Append(c); }
      else { result.Append('\\\\', slashes); result.Append(c); }
      slashes = 0;
    }
    result.Append('\\\\', slashes * 2); result.Append('\\"'); return result.ToString();
  }
  static int Main(string[] args) {
    var argv = new StringBuilder(Quote(${literal(script)}));
    foreach (string arg in args) argv.Append(" ").Append(Quote(arg));
    var info = new ProcessStartInfo(${literal(runtime)}, argv.ToString());
    info.UseShellExecute = false;
    using (var child = Process.Start(info)) { child.WaitForExit(); return child.ExitCode; }
  }
}
`);
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/target:exe', `/out:${executable}`, csharp], { windowsHide: true, stdio: 'pipe', timeout: 30_000 });
}
