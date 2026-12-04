; clank for Windows: the installer.
;
; Per-user (no Administrator) for clank itself: %LOCALAPPDATA%\Programs\clank, a Start menu entry,
; an uninstaller. Only when Docker Desktop (or WSL) is missing does it ask Windows for
; Administrator rights, once, to run clank.ps1 install-docker: that downloads Docker's own signed
; installer from docker.com, checks its signature, and installs it. Docker's terms are shown
; here first, and nothing is installed unless you accept them.
;
; The containers aren't in this file: clank downloads them (from GHCR) the first time it opens.
;
; Build: iscc /DAppVersion=0.4.24 windows\installer\clank.iss  (unsigned; see windows/SIGNING.md)  ->  windows\installer\Output\clank-setup-<version>.exe

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{6C8E2B0B-5D7B-4C47-9C1E-2F4C8E1A7C55}
AppName=clank
AppVersion={#AppVersion}
AppVerName=clank {#AppVersion}
AppPublisher=caelenm
AppPublisherURL=https://github.com/caelenm/clank
AppSupportURL=https://github.com/caelenm/clank/issues
DefaultDirName={localappdata}\Programs\clank
DisableDirPage=yes
DefaultGroupName=clank
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.19045
OutputBaseFilename=clank-setup-{#AppVersion}
OutputDir=Output
SetupIconFile=..\clank.ico
UninstallDisplayIcon={app}\clank.ico
UninstallDisplayName=clank
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
CloseApplications=no
RestartIfNeededByRun=no
;
; Release builds are code signed (Azure Artifact Signing): Smart App Control and SmartScreen refuse
; or warn about unsigned installers. CI passes /DSign and /Sazsign=... (.github/workflows/windows.yml);
; it signs Setup itself and the uninstaller it writes.
#ifdef Sign
SignTool=azsign
SignedUninstaller=yes
#endif

[Files]
Source: "..\clank.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\clank-host.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\clank-common.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\docker-compose.yml"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\VERSION"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\clank.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\clank"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; \
  Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\clank.ps1"" open"; \
  WorkingDir: "{app}"; IconFilename: "{app}\clank.ico"; Comment: "A coding agent, sandboxed in Docker"
Name: "{userdesktop}\clank"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; \
  Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\clank.ps1"" open"; \
  WorkingDir: "{app}"; IconFilename: "{app}\clank.ico"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; \
  Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File ""{app}\clank.ps1"" open"; \
  Description: "Open clank now"; Flags: postinstall nowait skipifsilent; Check: not NeedsRestart

[UninstallRun]
; Removes clank's containers. Your data (Docker volumes clank_*, %LOCALAPPDATA%\Clank) is kept unless
; you choose otherwise below (CurUninstallStepChanged).
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; \
  Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""{app}\clank.ps1"" uninstall"; \
  Flags: runhidden waituntilterminated; RunOnceId: "ClankDown"

[Code]
var
  DockerPage: TWizardPage;
  DockerAccept: TNewCheckBox;
  Restart: Boolean;

function DockerInstalled: Boolean;
begin
  Result := FileExists(ExpandConstant('{commonpf64}\Docker\Docker\Docker Desktop.exe'));
end;

function WslInstalled: Boolean;
var
  Code: Integer;
begin
  Result := Exec(ExpandConstant('{sys}\wsl.exe'), '--status', '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

procedure OpenTerms(Sender: TObject);
var
  Code: Integer;
begin
  ShellExec('open', 'https://www.docker.com/legal/docker-subscription-service-agreement/', '', '', SW_SHOWNORMAL, ewNoWait, Code);
end;

procedure InitializeWizard;
var
  Text: TNewStaticText;
  Link: TNewStaticText;
begin
  Restart := False;
  if DockerInstalled and WslInstalled then exit;
  DockerPage := CreateCustomPage(wpWelcome, 'Docker Desktop', 'clank runs in Docker. This PC doesn''t have it yet.');
  Text := TNewStaticText.Create(DockerPage);
  Text.Parent := DockerPage.Surface;
  Text.WordWrap := True;
  Text.Width := DockerPage.SurfaceWidth;
  Text.Caption :=
    'Setup will download Docker Desktop from docker.com, check that it is signed by Docker Inc, and install it ' +
    '(Windows will ask for Administrator rights once). It also turns on WSL if needed. Windows then needs a restart.' + #13#10#13#10 +
    'Docker Desktop is free for personal use, education, non-commercial open source, and businesses with fewer than ' +
    '250 employees and under $10 million in annual revenue. Larger businesses need a paid Docker subscription.';
  Text.AdjustHeight;
  Link := TNewStaticText.Create(DockerPage);
  Link.Parent := DockerPage.Surface;
  Link.Top := Text.Top + Text.Height + ScaleY(12);
  Link.Caption := 'Read the Docker Subscription Service Agreement';
  Link.Font.Color := clHotLight;
  Link.Font.Style := [fsUnderline];
  Link.Cursor := crHand;
  Link.OnClick := @OpenTerms;
  DockerAccept := TNewCheckBox.Create(DockerPage);
  DockerAccept.Parent := DockerPage.Surface;
  DockerAccept.Top := Link.Top + Link.Height + ScaleY(16);
  DockerAccept.Width := DockerPage.SurfaceWidth;
  DockerAccept.Caption := 'I accept the Docker Subscription Service Agreement';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if (DockerPage <> nil) and (CurPageID = DockerPage.ID) and not DockerAccept.Checked then
  begin
    MsgBox('clank needs Docker Desktop. Accept Docker''s terms to continue, or cancel Setup.', mbInformation, MB_OK);
    Result := False;
  end;
end;

function NeedsRestart: Boolean;
begin
  Result := Restart;
end;

function NeedRestart: Boolean;
begin
  Result := Restart;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
  Params: String;
begin
  if (CurStep <> ssPostInstall) or (DockerPage = nil) then exit;
  WizardForm.StatusLabel.Caption := 'Installing Docker Desktop (this takes a few minutes)...';
  Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\clank.ps1') + '" install-docker -ForUser "' + GetUserNameString + '"';
  if not ShellExec('runas', ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params, '', SW_SHOWMINIMIZED, ewWaitUntilTerminated, Code) then
  begin
    MsgBox('Docker Desktop wasn''t installed (Administrator rights were refused). Run Setup again to install it.', mbError, MB_OK);
    exit;
  end;
  if Code = 3010 then
    Restart := True
  else if Code <> 0 then
    MsgBox('Installing Docker Desktop failed. The details are in ' + ExpandConstant('{%TEMP}') + '\clank-install-docker.log' + #13#10 +
      'You can install Docker Desktop yourself from docker.com, then open clank from the Start menu.', mbError, MB_OK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Code: Integer;
begin
  if CurUninstallStep <> usPostUninstall then exit;
  if UninstallSilent then exit;
  if MsgBox('Also delete clank''s data (your chats, settings, cloned repos and installed packages)?' + #13#10#13#10 +
      'Your own folders that you shared with clank are never touched.', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
    Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -ExecutionPolicy Bypass -Command "$d = Get-Command docker.exe -ErrorAction SilentlyContinue; if ($d) { & $d.Source volume ls -q --filter label=com.docker.compose.project=clank | ForEach-Object { & $d.Source volume rm $_ } }; Remove-Item -Recurse -Force ''' + ExpandConstant('{localappdata}\Clank') + '''"',
      '', SW_HIDE, ewWaitUntilTerminated, Code);
end;
