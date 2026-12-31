#include "automation_policy.h"
#include "win.h"
#include <array>
#include <vector>

// The only argument string is static. No user text reaches the shell. Pass
// just the three redirected handles to the hidden catalog process.
struct Handle {
    HANDLE value = nullptr;
    void close() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
        value = nullptr;
    }
    ~Handle() { close(); }
};
struct Attributes {
    LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
    ~Attributes() {
        if (value) DeleteProcThreadAttributeList(value);
    }
};

static bool drain(HANDLE pipe, std::string *out) {
    std::array<char, 16384> bytes;
    for (unsigned j = 0; j < 32; ++j) {
        DWORD available = 0, n = 0;
        if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr))
            return GetLastError() == ERROR_BROKEN_PIPE;
        if (!available) return true;
        DWORD amount = available < bytes.size() ? available : static_cast<DWORD>(bytes.size());
        if (!ReadFile(pipe, bytes.data(), amount, &n, nullptr)) return false;
        if (out) {
            if (out->size() + n > 8u * 1024 * 1024) return false;
            out->append(bytes.data(), n);
        }
    }
    return true;
}

bool cu_catalog(CuList *list, uint64_t token) {
    wchar_t system[MAX_PATH + 1];
    UINT length = GetSystemDirectoryW(system, MAX_PATH);
    if (!length || length >= MAX_PATH) return false;
    std::wstring exe = std::wstring(system) + L"\\WindowsPowerShell\\v1.0\\powershell.exe";
    std::wstring command = L"\"" + exe +
                           L"\" -NoLogo -NoProfile -NonInteractive -Command "
                           L"\"$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); "
                           L"Get-StartApps | Select-Object Name,AppID | ForEach-Object { ConvertTo-Json "
                           L"-InputObject $_ -Compress -Depth 3 }\"";
    SECURITY_ATTRIBUTES sa = {sizeof(sa), nullptr, TRUE};
    Handle output, out_write, error, err_write, input, process, thread;
    input.value =
        CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr);
    if (input.value == INVALID_HANDLE_VALUE || !CreatePipe(&output.value, &out_write.value, &sa, 0) ||
        !CreatePipe(&error.value, &err_write.value, &sa, 0))
        return false;
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<uint8_t> buffer(size);
    Attributes attrs;
    auto raw = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(buffer.data());
    if (!InitializeProcThreadAttributeList(raw, 1, 0, &size)) return false;
    attrs.value = raw;
    HANDLE handles[] = {input.value, out_write.value, err_write.value};
    if (!UpdateProcThreadAttribute(raw, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles),
                                   nullptr, nullptr))
        return false;
    STARTUPINFOEXW si = {};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = handles[0];
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];
    si.lpAttributeList = raw;
    PROCESS_INFORMATION pi = {};
    if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, TRUE,
                        CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr, &si.StartupInfo,
                        &pi))
        return false;
    process.value = pi.hProcess;
    thread.value = pi.hThread;
    out_write.close();
    err_write.close();
    std::string data;
    auto deadline = GetTickCount64() + 5000;
    bool success = cu_collect_catalog(
        [&] { return !pc_cu_cancelled(token) && GetTickCount64() < deadline; },
        [&] { return drain(output.value, &data) && drain(error.value, nullptr); },
        [&] { return WaitForSingleObject(process.value, 10) == WAIT_OBJECT_0; },
        [&] {
            DWORD status = 0;
            return GetExitCodeProcess(process.value, &status) && !status;
        });
    if (!success) {
        if (WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT) TerminateProcess(process.value, 1);
        WaitForSingleObject(process.value, 1000);
        return false;
    }
    // One envelope per row. The Blood catalog validates and deduplicates it.
    for (size_t offset = 0; offset < data.size();) {
        auto end = data.find('\n', offset);
        if (end == std::string::npos) end = data.size();
        if (end != offset) cu_append(list, nullptr, "", "", data.substr(offset, end - offset).c_str());
        offset = end + 1;
    }
    return true;
}
