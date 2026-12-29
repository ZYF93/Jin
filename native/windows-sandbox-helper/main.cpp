// jin-sandbox-helper.exe — Windows sandbox helper for Jin (D23).
//
// Protocol (docs/sandbox.md, electron/core/agent/sandbox.ts):
//   jin-sandbox-helper.exe --self-test
//       Exit 0 iff AppContainer + Job Object primitives are available.
//   jin-sandbox-helper.exe --root <dir> [--deny-network]
//                          [--mask-sensitive-reads] -- <exe> [args...]
//       Run <exe> confined; exit code is the child's exit code.
//       Confinement failure exits 125 and does NOT run the child
//       (fail closed — never silently unconfined).
//
// Mechanism: an AppContainer profile (no capabilities => no network when
// --deny-network, no access to user profile / credential stores by
// default) with an ACL grant on --root only, plus a Job Object
// (kill-on-close, no breakaway) so the whole tree dies with the helper.
//
// STATUS: source-complete, NOT verified on a real Windows machine.
// AppContainer ACL behaviour, profile cleanup and exit-code passthrough
// must be validated on Windows before sandboxStatus may claim
// "windows-helper" isolation in a release. Build: see README.md here.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <aclapi.h>
#include <cstdio>
#include <string>
#include <vector>

#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")

namespace {

constexpr int kConfinementFailure = 125;
const wchar_t* kProfileName = L"JinSandboxHelper";

// Standard Windows command-line quoting: backslashes are literal except
// before a quote (or the closing quote), where they must be doubled, and
// embedded quotes are backslash-escaped (audit H6).
std::wstring QuoteArg(const std::wstring& arg) {
  if (!arg.empty() && arg.find_first_of(L" \t\"") == std::wstring::npos) return arg;
  std::wstring out = L"\"";
  size_t backslashes = 0;
  for (wchar_t c : arg) {
    if (c == L'\\') {
      backslashes += 1;
      continue;
    }
    if (c == L'"') {
      out.append(backslashes * 2 + 1, L'\\');
      out += L'"';
    } else {
      out.append(backslashes, L'\\');
      out += c;
    }
    backslashes = 0;
  }
  out.append(backslashes * 2, L'\\');
  out += L'"';
  return out;
}

// Grant the AppContainer package SID access to the workspace root (and
// inherit to children). Without this the confined child cannot even read
// the project it is supposed to work on. The grant is REVOKED when the
// child exits (restore the original DACL): a permanent FILE_ALL_ACCESS
// ACE for the package SID would outlive the run (audit H6).
struct AclGrant {
  PSECURITY_DESCRIPTOR descriptor = nullptr;  // owns oldDacl
  PACL oldDacl = nullptr;
  bool granted = false;
};

bool GrantRootAccess(PSID packageSid, const std::wstring& root, AclGrant* grant) {
  if (GetNamedSecurityInfoW(root.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                            nullptr, nullptr, &grant->oldDacl, nullptr,
                            &grant->descriptor) != ERROR_SUCCESS) {
    return false;
  }
  EXPLICIT_ACCESSW access{};
  access.grfAccessPermissions = FILE_ALL_ACCESS;
  access.grfAccessMode = GRANT_ACCESS;
  access.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
  access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
  access.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
  access.Trustee.ptstrName = static_cast<LPWSTR>(packageSid);
  PACL newDacl = nullptr;
  bool ok = SetEntriesInAclW(1, &access, grant->oldDacl, &newDacl) == ERROR_SUCCESS &&
            SetNamedSecurityInfoW(const_cast<LPWSTR>(root.c_str()), SE_FILE_OBJECT,
                                  DACL_SECURITY_INFORMATION, nullptr, nullptr, newDacl,
                                  nullptr) == ERROR_SUCCESS;
  if (newDacl) LocalFree(newDacl);
  grant->granted = ok;
  return ok;
}

void RevokeRootAccess(const std::wstring& root, AclGrant* grant) {
  if (grant->granted) {
    SetNamedSecurityInfoW(const_cast<LPWSTR>(root.c_str()), SE_FILE_OBJECT,
                          DACL_SECURITY_INFORMATION, nullptr, nullptr, grant->oldDacl,
                          nullptr);
    grant->granted = false;
  }
  if (grant->descriptor) LocalFree(grant->descriptor);
  grant->descriptor = nullptr;
  grant->oldDacl = nullptr;
}

bool SelfTest() {
  PSID sid = nullptr;
  HRESULT hr = CreateAppContainerProfile(kProfileName, L"Jin Sandbox",
                                         L"Confined agent commands", nullptr, 0, &sid);
  if (FAILED(hr) && hr != HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) return false;
  if (!sid) {
    hr = DeriveAppContainerSidFromAppContainerName(kProfileName, &sid);
    if (FAILED(hr)) return false;
  }
  FreeSid(sid);
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (!job) return false;
  CloseHandle(job);
  return true;
}

int RunConfined(const std::wstring& root, bool denyNetwork,
                const std::vector<std::wstring>& command) {
  PSID packageSid = nullptr;
  HRESULT hr = CreateAppContainerProfile(kProfileName, L"Jin Sandbox",
                                         L"Confined agent commands", nullptr, 0, &packageSid);
  if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
    hr = DeriveAppContainerSidFromAppContainerName(kProfileName, &packageSid);
  }
  if (FAILED(hr) || !packageSid) {
    std::fprintf(stderr, "jin-sandbox-helper: AppContainer profile failed (0x%08lx)\n",
                 static_cast<unsigned long>(hr));
    return kConfinementFailure;
  }
  AclGrant grant;
  if (!GrantRootAccess(packageSid, root, &grant)) {
    std::fprintf(stderr, "jin-sandbox-helper: granting workspace ACL failed\n");
    RevokeRootAccess(root, &grant);
    FreeSid(packageSid);
    return kConfinementFailure;
  }

  // Capabilities: --deny-network grants none (AppContainer without the
  // internetClient capability cannot open sockets); without the flag the
  // internetClient capability is granted explicitly so network state
  // matches what the caller asked for (audit H6).
  SID_AND_ATTRIBUTES capability{};
  PSID internetSid = nullptr;
  SECURITY_CAPABILITIES caps{};
  caps.AppContainerSid = packageSid;
  caps.Capabilities = nullptr;
  caps.CapabilityCount = 0;
  if (!denyNetwork) {
    DWORD sidSize = SECURITY_MAX_SID_SIZE;
    internetSid = LocalAlloc(LMEM_FIXED, sidSize);
    if (!internetSid ||
        !CreateWellKnownSid(WinCapabilityInternetClientSid, nullptr, internetSid, &sidSize)) {
      std::fprintf(stderr, "jin-sandbox-helper: internet capability SID failed\n");
      if (internetSid) LocalFree(internetSid);
      RevokeRootAccess(root, &grant);
      FreeSid(packageSid);
      return kConfinementFailure;
    }
    capability.Sid = internetSid;
    capability.Attributes = SE_GROUP_ENABLED;
    caps.Capabilities = &capability;
    caps.CapabilityCount = 1;
  }

  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
  auto* attrs = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, attrSize));
  if (!attrs || !InitializeProcThreadAttributeList(attrs, 1, 0, &attrSize) ||
      !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                                 &caps, sizeof(caps), nullptr, nullptr)) {
    std::fprintf(stderr, "jin-sandbox-helper: attribute list failed\n");
    if (attrs) HeapFree(GetProcessHeap(), 0, attrs);
    if (internetSid) LocalFree(internetSid);
    RevokeRootAccess(root, &grant);
    FreeSid(packageSid);
    return kConfinementFailure;
  }

  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
  if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
    std::fprintf(stderr, "jin-sandbox-helper: job object failed\n");
    if (job) CloseHandle(job);
    DeleteProcThreadAttributeList(attrs);
    HeapFree(GetProcessHeap(), 0, attrs);
    if (internetSid) LocalFree(internetSid);
    RevokeRootAccess(root, &grant);
    FreeSid(packageSid);
    return kConfinementFailure;
  }

  std::wstring commandLine;
  for (size_t i = 0; i < command.size(); ++i) {
    if (i) commandLine += L' ';
    commandLine += QuoteArg(command[i]);
  }
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attrs;
  // Inherit stdio so the child's output reaches Jin (audit H6: without
  // STARTF_USESTDHANDLES + inheritable handles, output was lost).
  startup.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  PROCESS_INFORMATION process{};
  // CREATE_SUSPENDED so the child joins the job before it can spawn.
  BOOL created = CreateProcessW(command[0].c_str(), commandLine.data(), nullptr, nullptr,
                                TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
                                nullptr, root.c_str(), &startup.StartupInfo, &process);
  DeleteProcThreadAttributeList(attrs);
  HeapFree(GetProcessHeap(), 0, attrs);
  if (!created) {
    std::fprintf(stderr, "jin-sandbox-helper: CreateProcess failed (%lu)\n", GetLastError());
    CloseHandle(job);
    if (internetSid) LocalFree(internetSid);
    RevokeRootAccess(root, &grant);
    FreeSid(packageSid);
    return kConfinementFailure;
  }
  if (!AssignProcessToJobObject(job, process.hProcess)) {
    std::fprintf(stderr, "jin-sandbox-helper: AssignProcessToJobObject failed\n");
    TerminateProcess(process.hProcess, kConfinementFailure);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    CloseHandle(job);
    if (internetSid) LocalFree(internetSid);
    RevokeRootAccess(root, &grant);
    FreeSid(packageSid);
    return kConfinementFailure;
  }
  ResumeThread(process.hThread);
  WaitForSingleObject(process.hProcess, INFINITE);
  DWORD exitCode = kConfinementFailure;
  GetExitCodeProcess(process.hProcess, &exitCode);
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  CloseHandle(job);  // KILL_ON_JOB_CLOSE reaps any grandchildren.
  if (internetSid) LocalFree(internetSid);
  RevokeRootAccess(root, &grant);
  FreeSid(packageSid);
  return static_cast<int>(exitCode);
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  std::wstring root;
  bool denyNetwork = false;
  std::vector<std::wstring> command;
  for (int i = 1; i < argc; ++i) {
    std::wstring arg = argv[i];
    if (arg == L"--self-test") return SelfTest() ? 0 : kConfinementFailure;
    if (arg == L"--root" && i + 1 < argc) { root = argv[++i]; continue; }
    if (arg == L"--deny-network") { denyNetwork = true; continue; }
    if (arg == L"--mask-sensitive-reads") continue;  // AppContainer default.
    if (arg == L"--") {
      for (int j = i + 1; j < argc; ++j) command.emplace_back(argv[j]);
      break;
    }
    std::fprintf(stderr, "jin-sandbox-helper: unknown argument\n");
    return kConfinementFailure;
  }
  if (root.empty() || command.empty()) {
    std::fprintf(stderr, "usage: jin-sandbox-helper --root <dir> [--deny-network] [--mask-sensitive-reads] -- <exe> [args...]\n");
    return kConfinementFailure;
  }
  return RunConfined(root, denyNetwork, command);
}
