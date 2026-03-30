[Setup]
AppName=Print Agent
AppVersion=1.1.0
AppPublisher=Print Agent
DefaultDirName={autopf}\Print Agent
DefaultGroupName=Print Agent
UninstallDisplayIcon={app}\PrintAgent.exe
OutputDir=dist
OutputBaseFilename=PrintAgentSetup
Compression=lzma2
SolidCompression=yes
PrivilegesRequired=lowest
SetupIconFile=
DisableProgramGroupPage=yes

[Files]
Source: "PrintAgent.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
; Start menu shortcut
Name: "{group}\Print Agent"; Filename: "{app}\PrintAgent.exe"
Name: "{group}\Uninstall Print Agent"; Filename: "{uninstallexe}"
; Auto-start on login (user startup folder)
Name: "{userstartup}\Print Agent"; Filename: "{app}\PrintAgent.exe"

[Run]
; Launch after install
Filename: "{app}\PrintAgent.exe"; Description: "Launch Print Agent"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Clean up generated files
Type: files; Name: "{app}\config.json"
Type: files; Name: "{app}\print-agent.log"

[Code]
// Kill the running agent before uninstall/upgrade
procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  if CurStep = ssInstall then
  begin
    Exec('taskkill', '/f /im PrintAgent.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  ResultCode: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    Exec('taskkill', '/f /im PrintAgent.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  end;
end;
