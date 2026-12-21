import { execFile } from 'node:child_process';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const runPowerShell = promisify(execFile);
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$installed = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages)
if (!$env:INKFALL_OCR_IMAGE) {
    @{ languages = @($installed | ForEach-Object { $_.LanguageTag }) } | ConvertTo-Json -Compress
    exit
}

$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
    $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
} | Select-Object -First 1
function Wait-WinRT($operation, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}

$file = Wait-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:INKFALL_OCR_IMAGE)) ([Windows.Storage.StorageFile])
$stream = Wait-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
try {
    $decoder = Wait-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $transform = [Windows.Graphics.Imaging.BitmapTransform]::new()
    $largest = [Math]::Max($decoder.PixelWidth, $decoder.PixelHeight)
    $max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
    if ($largest -gt $max) {
        $scale = $max / $largest
        $transform.ScaledWidth = [Math]::Max(1, [Math]::Floor($decoder.PixelWidth * $scale))
        $transform.ScaledHeight = [Math]::Max(1, [Math]::Floor($decoder.PixelHeight * $scale))
    }
    $bitmap = Wait-WinRT ($decoder.GetSoftwareBitmapAsync(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore,
        $transform, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,
        [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
        $best = @()
        $bestScore = -1
        $languages = $installed | Where-Object { $env:INKFALL_OCR_LANGUAGE -eq 'auto' -or $_.LanguageTag -eq $env:INKFALL_OCR_LANGUAGE }
        foreach ($language in $languages) {
            $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
            if ($null -eq $engine) { continue }
            $result = Wait-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            $lines = @($result.Lines | ForEach-Object { $_.Text })
            $score = [regex]::Matches(($lines -join ''), '[\p{L}\p{N}]').Count
            if ($score -gt $bestScore) {
                $best = $lines
                $bestScore = $score
            }
        }
        @{ lines = $best; recognized = ($bestScore -ge 0) } | ConvertTo-Json -Compress
    } finally { $bitmap.Dispose() }
} finally { $stream.Dispose() }
`;
// Windows 的中日文识别会在每个字之间插空格；汉字、假名和全角标点之间的空格去掉，其余（英文单词、数字）保留
const CJK = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々〆，。！？、；：（）「」『』【】《》…・．`;
const CJK_GAP = new RegExp(`(?<=[${CJK}])[ \\t]+(?=[${CJK}])`, 'gu');
export const joinCjk = (line) => line.replace(CJK_GAP, '');

const ARGS = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')];

export class WindowsOcr {
  constructor({ platform = process.platform, execute = runPowerShell } = {}) {
    this.platform = platform;
    this.execute = execute;
    this.probe = null;
    this.problem = platform === 'win32' ? '尚未检查 Windows OCR 识别语言' : '本机 OCR 只支持 Windows';
  }

  async invoke(path, language, signal) {
    try {
      const { stdout } = await this.execute('powershell.exe', ARGS, {
        env: { ...process.env, INKFALL_OCR_IMAGE: path, INKFALL_OCR_LANGUAGE: language },
        timeout: 20_000, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024, signal
      });
      return JSON.parse(stdout);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error.killed) throw new Error('Windows OCR 超时（20 秒）');
      if (error.code === 'ENOENT') throw new Error('找不到 powershell.exe');
      if (error.code === 'EPERM' || error.code === 'EACCES') throw new Error(`无法启动 powershell.exe（${error.code}）`);
      throw new Error(path ? 'Windows OCR 识别失败，可能无法解码该图片' : '无法检查 Windows OCR 识别语言');
    }
  }

  async check() {
    if (this.platform !== 'win32') return [];
    this.probe ??= this.invoke('', '').then(({ languages }) => {
      this.problem = languages.length ? null : 'Windows 未安装可用的 OCR 识别语言';
      return languages;
    }).catch((error) => {
      this.problem = error.message;
      this.probe = null;
      return [];
    });
    return this.probe;
  }

  async read(image, language = 'auto', signal) {
    const installed = await this.check();
    if (this.problem) throw new Error(this.problem);
    const selected = language.toLowerCase() === 'auto' ? 'auto'
      : installed.find((tag) => tag.toLowerCase() === language.toLowerCase());
    if (!selected) throw new Error(`Windows OCR 未安装该识别语言。可用语言：${installed.join('、')}`);
    signal?.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(), 'inkfall-ocr-'));
    const path = join(dir, 'image');
    try {
      await writeFile(path, image, { signal });
      const { lines, recognized } = await this.invoke(path, selected, signal);
      if (!recognized) throw new Error('Windows 没有可用的 OCR 识别引擎');
      return lines.map(joinCjk).join('\n').trim();
    } finally {
      await rm(path, { force: true });
      await rmdir(dir);
    }
  }
}
