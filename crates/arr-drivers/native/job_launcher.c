#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>

#define LAUNCH_FAILED ((int)0xe1234101)

/* Skip launcher arguments. Preserve Windows argv quoting unchanged. */
static wchar_t *skip_arg(wchar_t *arg) {
    if (*arg == L'"') {
        ++arg;
        while (*arg && *arg != L'"') ++arg;
        if (*arg) ++arg;
    } else {
        while (*arg && *arg != L' ' && *arg != L'\t') ++arg;
    }
    while (*arg == L' ' || *arg == L'\t') ++arg;
    return arg;
}

int wmain(int argc, wchar_t **argv) {
    int result = LAUNCH_FAILED;
    HANDLE parent = NULL, job = NULL;
    SIZE_T size = 0;
    STARTUPINFOEXW startup = {0};
    PROCESS_INFORMATION child = {0};
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    BOOL initialized = FALSE;

    if (argc < 5) return result;
    parent = OpenProcess(SYNCHRONIZE, FALSE, wcstoul(argv[1], NULL, 10));
    if (!parent || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) goto cleanup;
    job = CreateJobObjectW(NULL, NULL);
    if (!job) goto cleanup;
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        goto cleanup;

    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    if (!startup.lpAttributeList) goto cleanup;
    initialized = InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &size);
    if (!initialized ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &job, sizeof(job), NULL, NULL))
        goto cleanup;

    wchar_t *command = skip_arg(skip_arg(skip_arg(skip_arg(GetCommandLineW()))));
    if (!CreateProcessW(argv[4], command, NULL, NULL, TRUE,
                        CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, NULL, NULL,
                        &startup.StartupInfo, &child))
        goto cleanup;
    CloseHandle(child.hThread);
    HANDLE ready = CreateFileW(argv[2], GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_NEW,
                               FILE_ATTRIBUTE_NORMAL, NULL);
    if (ready) {
        DWORD written;
        WriteFile(ready, &child.dwProcessId, sizeof(child.dwProcessId), &written, NULL);
        CloseHandle(ready);
        HANDLE owners[] = {child.hProcess, parent};
        DWORD reason;
        do {
            reason = WaitForMultipleObjects(2, owners, FALSE, 10);
        } while (reason == WAIT_TIMEOUT && GetFileAttributesW(argv[3]) == INVALID_FILE_ATTRIBUTES);
        DWORD status;
        if (reason == WAIT_OBJECT_0 && GetExitCodeProcess(child.hProcess, &status))
            result = (int)status;
        else if (reason == WAIT_TIMEOUT)
            result = 1;
    }
    CloseHandle(child.hProcess);

cleanup:
    if (job) {
        TerminateJobObject(job, 1);
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        while (QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                         &accounting, sizeof(accounting), NULL) &&
               accounting.ActiveProcesses != 0)
            Sleep(1);
        CloseHandle(job);
    }
    if (initialized) DeleteProcThreadAttributeList(startup.lpAttributeList);
    if (startup.lpAttributeList) HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
    if (parent) CloseHandle(parent);
    return result;
}
