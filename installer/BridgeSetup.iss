#ifndef StageDir
  #error StageDir must point to a verified runtime payload
#endif
#ifndef AppVersion
  #error AppVersion must match package.json
#endif

[Setup]
AppName=Codex Telegram Bridge
AppVersion={#AppVersion}
VersionInfoVersion={#AppVersion}
AppId={{C869F49B-18BD-4531-B2F3-AC9A835A648D}
AppPublisher=Codex Telegram Bridge contributors
DefaultDirName={localappdata}\Programs\CodexTelegramBridge
DisableDirPage=yes
UsePreviousAppDir=no
DefaultGroupName=Codex Telegram Bridge
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\current\BridgeTray.exe
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
CloseApplications=no
RestartApplications=no
AppMutex=CodexTelegramBridge.BridgeTray.SingleInstance
SetupMutex=CodexTelegramBridge.Installation
UsePreviousTasks=no
LicenseFile={#StageDir}\LICENSE
SetupIconFile={#StageDir}\Assets\bridge-tray.ico
OutputBaseFilename=CodexTelegramBridge-Setup-win-x64
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[CustomMessages]
english.Autostart=Start Codex Telegram Bridge when I sign in
russian.Autostart=Запускать Codex Telegram Bridge при входе в Windows
english.DedicatedFolder=Setup only writes to the dedicated per-user Codex Telegram Bridge installation folder.
russian.DedicatedFolder=Установщик может записывать файлы только в папку Codex Telegram Bridge текущего пользователя.
english.UnexpectedFiles=The Bridge folders contain unexpected files or links. Setup did not touch them.
russian.UnexpectedFiles=В папках бриджа есть неожиданные файлы или ссылки. Установщик их не изменил.
english.QuitFirst=Quit Codex Telegram Bridge from its tray menu, then retry. Codex Desktop can stay open.
russian.QuitFirst=Выйдите из Codex Telegram Bridge через меню трея и повторите попытку. Codex Desktop можно оставить открытым.
english.WmiCheck=Setup could not check whether Bridge is running. Restore Windows WMI and retry.
russian.WmiCheck=Не удалось проверить, запущен ли бридж. Восстановите службу Windows WMI и повторите попытку.
english.RecoveryFailed=Setup could not recover the previous Bridge installation. No user data was changed.
russian.RecoveryFailed=Не удалось восстановить предыдущую установку. Данные пользователя не изменены.
english.UnwritableFolder=The per-user installation folder is not writable.
russian.UnwritableFolder=Нет доступа на запись в папку установки.
english.IncompletePayload=The staged installer payload is incomplete.
russian.IncompletePayload=Установочные файлы неполные.
english.MoveFailed=Setup could not move the current Bridge version. It is unchanged.
russian.MoveFailed=Не удалось переместить текущую версию бриджа. Она не изменена.
english.ActivationRecover=Activation failed. Your old version is in the previous folder. Run Setup again to recover it.
russian.ActivationRecover=Не удалось активировать новую версию. Старая сохранена в папке previous. Запустите установщик ещё раз, чтобы восстановить её.
english.ActivationPreserved=Activation failed. The previous Bridge version and user data were preserved.
russian.ActivationPreserved=Не удалось активировать новую версию. Предыдущая версия и данные пользователя сохранены.
english.Activating=Activating the new Bridge files...
russian.Activating=Заменяем файлы бриджа новой версией...
english.Cleaning=Removing old files and finishing installation...
russian.Cleaning=Удаляем старые файлы и завершаем установку...
english.UnsafeUninstall=The installation folders are not safe to remove. No user data was changed.
russian.UnsafeUninstall=Папки установки нельзя безопасно удалить. Данные пользователя не изменены.
english.RemoveFailed=Bridge program files could not be removed. Quit Bridge and retry.
russian.RemoveFailed=Не удалось удалить файлы приложения. Выйдите из бриджа и повторите попытку.

[Tasks]
Name: "autostart"; Description: "{cm:Autostart}"; Flags: unchecked; Check: IsFreshSetup

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}\incoming"; Flags: ignoreversion recursesubdirs createallsubdirs uninsneveruninstall

[Icons]
Name: "{autoprograms}\Codex Telegram Bridge"; Filename: "{app}\current\BridgeTray.exe"; WorkingDir: "{app}\current"

[Code]
const
  ReparsePoint = $400;
  DirectoryAttribute = $10;
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  ApprovalKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run';
  RunName = 'CodexTelegramBridgeInstalledTray';
var
  ActivationFailed: Boolean;
  HasOldRuntime: Boolean;

function GetAttrs(Path: String): LongWord;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function ProductPath(const Name: String): String;
begin
  Result := AddBackslash(ExpandConstant('{app}')) + Name;
end;

function OwnInstallPath: Boolean;
var
  AppDir, Expected: String;
  Attrs, ParentAttrs: LongWord;
begin
  AppDir := ExpandConstant('{app}');
  Expected := ExpandConstant('{localappdata}\Programs\CodexTelegramBridge');
  Attrs := GetAttrs(AppDir);
  ParentAttrs := GetAttrs(ExtractFileDir(Expected));
  Result := (CompareText(AppDir, Expected) = 0) and
    ((Attrs = LongWord($FFFFFFFF)) or (((Attrs and DirectoryAttribute) <> 0) and ((Attrs and ReparsePoint) = 0))) and
    ((ParentAttrs = LongWord($FFFFFFFF)) or (((ParentAttrs and DirectoryAttribute) <> 0) and ((ParentAttrs and ReparsePoint) = 0)));
end;

function PlainTree(const Path: String): Boolean;
var
  Attrs: LongWord;
  Item: TFindRec;
begin
  Attrs := GetAttrs(Path);
  Result := (Attrs = LongWord($FFFFFFFF)) or
    (((Attrs and DirectoryAttribute) <> 0) and ((Attrs and ReparsePoint) = 0));
  if not Result or (Attrs = LongWord($FFFFFFFF)) then
    exit;
  if FindFirst(AddBackslash(Path) + '*', Item) then
  begin
    try
      repeat
        if (Item.Name <> '.') and (Item.Name <> '..') then
        begin
          if ((Item.Attributes and ReparsePoint) <> 0) or
             (((Item.Attributes and DirectoryAttribute) <> 0) and
              not PlainTree(AddBackslash(Path) + Item.Name)) then
          begin
            Result := False;
            exit;
          end;
        end;
      until not FindNext(Item);
    finally
      FindClose(Item);
    end;
  end;
end;

function IsRuntime(const Path: String): Boolean;
begin
  Result := FileExists(AddBackslash(Path) + 'installed-runtime.json');
end;

function DeleteProductTree(const Name: String): Boolean;
var
  Path: String;
begin
  Result := False;
  if not OwnInstallPath then exit;
  Path := ProductPath(Name);
  if not PlainTree(Path) then exit;
  if DirExists(Path) then
    Result := DelTree(Path, True, True, True)
  else
    Result := True;
end;

function IsFreshSetup: Boolean;
begin
  Result := not IsRuntime(ProductPath('current')) and not IsRuntime(ProductPath('previous'));
end;

function InstalledExecutable: String;
begin
  Result := ProductPath('current\BridgeTray.exe');
end;

function ExistingRuntimeRunning: Boolean;
var
  Locator, Service, Processes, Item: Variant;
  I: Integer;
  ExePath, Root: String;
begin
  Result := False;
  Root := Lowercase(AddBackslash(ExpandConstant('{app}')));
  Locator := CreateOleObject('WbemScripting.SWbemLocator');
  Service := Locator.ConnectServer('.', 'root\cimv2');
  Processes := Service.ExecQuery('SELECT ExecutablePath FROM Win32_Process WHERE Name = ''node.exe'' OR Name = ''BridgeTray.exe''');
  for I := 0 to Processes.Count - 1 do
  begin
    Item := Processes.ItemIndex(I);
    if not VarIsNull(Item.ExecutablePath) then
    begin
      ExePath := Item.ExecutablePath;
      ExePath := Lowercase(ExePath);
      if Pos(Root, ExePath) = 1 then
      begin
        Result := True;
        exit;
      end;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Current, Incoming, Previous, Owner: String;
begin
  Result := CustomMessage('DedicatedFolder');
  if not OwnInstallPath then exit;
  Current := ProductPath('current');
  Incoming := ProductPath('incoming');
  Previous := ProductPath('previous');
  Owner := ProductPath('.bridge-installation');
  Result := CustomMessage('UnexpectedFiles');
  if not PlainTree(Current) or not PlainTree(Incoming) or not PlainTree(Previous) then exit;
  if (DirExists(Current) and not IsRuntime(Current)) or
     (DirExists(Previous) and not IsRuntime(Previous)) or
     (DirExists(Incoming) and not FileExists(Owner)) then exit;

  try
    Result := CustomMessage('QuitFirst');
    if ExistingRuntimeRunning then exit;
  except
    Log('Unable to check Bridge processes: ' + GetExceptionMessage);
    Result := CustomMessage('WmiCheck');
    exit;
  end;

  Result := CustomMessage('RecoveryFailed');
  if DirExists(Previous) and not DirExists(Current) then
    if not RenameFile(Previous, Current) then exit;
  HasOldRuntime := IsRuntime(Current);
  if not DeleteProductTree('incoming') or not DeleteProductTree('previous') then exit;

  Result := CustomMessage('UnwritableFolder');
  if not ForceDirectories(ExpandConstant('{app}')) then exit;
  if not FileExists(Owner) then
    if not SaveStringToFile(Owner, 'Codex Telegram Bridge installation' + #13#10, False) then exit;
  Result := '';
end;

procedure ActivatePayload;
var
  Current, Incoming, Previous: String;
  Activated: Boolean;
begin
  Current := ProductPath('current');
  Incoming := ProductPath('incoming');
  Previous := ProductPath('previous');
  if not IsRuntime(Incoming) or
     not FileExists(AddBackslash(Incoming) + 'BridgeTray.exe') or
     not FileExists(AddBackslash(Incoming) + 'runtime\node.exe') or
     not FileExists(AddBackslash(Incoming) + 'dist\index.js') then
    RaiseException(CustomMessage('IncompletePayload'));
  if ExistingRuntimeRunning then
    RaiseException(CustomMessage('QuitFirst'));
  if HasOldRuntime then
    if not RenameFile(Current, Previous) then
      RaiseException(CustomMessage('MoveFailed'));

  #ifdef TestFailActivation
    Activated := False;
  #else
    Activated := RenameFile(Incoming, Current);
  #endif
  if not Activated then
  begin
    if HasOldRuntime then
      if not RenameFile(Previous, Current) then
        RaiseException(CustomMessage('ActivationRecover'));
    RaiseException(CustomMessage('ActivationPreserved'));
  end;

  if not HasOldRuntime and WizardIsTaskSelected('autostart') then
    if not RegWriteStringValue(HKCU, RunKey, RunName, '"' + InstalledExecutable + '"') then
      Log('Unable to set autostart. It can be enabled in the Bridge tray.');
end;

procedure InitializeWizard;
begin
  WizardForm.Caption := WizardForm.Caption + ' {#AppVersion}';
end;

procedure CurStepChanged(Step: TSetupStep);
var
  ErrorText: String;
begin
  if Step = ssPostInstall then
  begin
    Log('Bridge Setup language: ' + ActiveLanguage);
    try
      Log('Bridge Setup phase: activation');
      WizardForm.StatusLabel.Caption := CustomMessage('Activating');
      WizardForm.StatusLabel.Update;
      ActivatePayload;
    except
      ActivationFailed := True;
      ErrorText := GetExceptionMessage;
      Log(ErrorText);
      SuppressibleMsgBox(ErrorText, mbError, MB_OK, IDOK);
    end;
  end;
  if Step = ssDone then
  begin
    if not ActivationFailed then
    begin
      Log('Bridge Setup phase: cleanup');
      WizardForm.StatusLabel.Caption := CustomMessage('Cleaning');
      WizardForm.StatusLabel.Update;
    end;
    if not DeleteProductTree('incoming') then
      Log('Could not remove the staging folder; the next setup will retry.');
    if not ActivationFailed then
      if not DeleteProductTree('previous') then
        Log('Could not remove the old runtime; the next setup will retry.');
  end;
end;

function GetCustomSetupExitCode: Integer;
begin
  if ActivationFailed then Result := 20 else Result := 0;
end;

function InitializeUninstall: Boolean;
begin
  Result := False;
  if not OwnInstallPath or
     not FileExists(ProductPath('.bridge-installation')) or
     not PlainTree(ProductPath('current')) or not PlainTree(ProductPath('incoming')) or
     not PlainTree(ProductPath('previous')) then
  begin
    SuppressibleMsgBox(CustomMessage('UnsafeUninstall'), mbError, MB_OK, IDOK);
    exit;
  end;
  try
    if ExistingRuntimeRunning then
    begin
      SuppressibleMsgBox(CustomMessage('QuitFirst'), mbError, MB_OK, IDOK);
      exit;
    end;
  except
    Log('Unable to check Bridge processes: ' + GetExceptionMessage);
    exit;
  end;
  Result := True;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var
  RunCommand: String;
begin
  if Step = usUninstall then
  begin
    if not DeleteProductTree('current') or not DeleteProductTree('incoming') or
       not DeleteProductTree('previous') then
    begin
      SuppressibleMsgBox(CustomMessage('RemoveFailed'), mbError, MB_OK, IDOK);
      Abort;
    end;
    if RegQueryStringValue(HKCU, RunKey, RunName, RunCommand) and
       (CompareText(RunCommand, '"' + InstalledExecutable + '"') = 0) then
      RegDeleteValue(HKCU, RunKey, RunName);
    RegDeleteValue(HKCU, ApprovalKey, RunName);
    DeleteFile(ProductPath('.bridge-installation'));
  end;
end;
