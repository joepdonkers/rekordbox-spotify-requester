import { spawn } from 'node:child_process';
import { config } from './config.js';

// Shows a native Windows toast through Windows PowerShell's WinRT bridge, so no browser has to be open.
// The script is fixed; guest text only travels in environment variables and is XML-escaped in PowerShell,
// so a song title or name can never become code.
// Silent unless DESKTOP_NOTIFICATION_SOUND=1: Windows plays it on the default audio device,
// which may be the DJ controller (= the PA).
const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$esc = { param($s) [System.Security.SecurityElement]::Escape([string]$s) }
$xml = '<toast activationType="protocol" launch="' + (& $esc $env:TOAST_URL) + '">' +
  '<visual><binding template="ToastGeneric">' +
  '<text>' + (& $esc $env:TOAST_TITLE) + '</text>' +
  '<text>' + (& $esc $env:TOAST_BODY) + '</text>' +
  '</binding></visual>' +
  $(if ($env:TOAST_SOUND -eq '1') { '<audio src="ms-winsoundevent:Notification.Default"/>' } else { '<audio silent="true"/>' }) +
  '</toast>'
$doc = New-Object Windows.Data.Xml.Dom.XmlDocument
$doc.LoadXml($xml)
$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
`;

const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64');

export const desktopNotificationsEnabled = () => config.desktopNotifications && process.platform === 'win32';

export function notifyDesktop({ title, body }) {
  if (!desktopNotificationsEnabled()) return;
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED],
    {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        TOAST_TITLE: title,
        TOAST_BODY: body,
        TOAST_URL: `http://127.0.0.1:${config.port}/dj`,
        TOAST_SOUND: config.notificationSound ? '1' : '0',
      },
    },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.on('error', (err) => console.warn(`Windows-melding mislukt: ${err.message}`));
  child.on('close', (code) => {
    if (code !== 0) console.warn(`Windows-melding mislukt: ${stderr.trim().split('\n')[0]}`);
  });
}
