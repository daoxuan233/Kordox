#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>

#define LAUNCH_FAILED ((int)0xe1234101)

static BOOL valid(HANDLE h) {
    return h != NULL && h != INVALID_HANDLE_VALUE;
}

/* Import just these pipe ends into the launcher, never into the target. */
static BOOL import_pipe(HANDLE parent, wchar_t *arg, HANDLE *out) {
    wchar_t *end;
    HANDLE source = (HANDLE)(UINT_PTR)wcstoull(arg, &end, 10);
    return !*end && valid(source) &&
        DuplicateHandle(parent, source, GetCurrentProcess(), out, 0, FALSE, DUPLICATE_SAME_ACCESS)
        && GetFileType(*out) == FILE_TYPE_PIPE;
}

static BOOL publish(HANDLE pipe, const void *data, DWORD size) {
    DWORD written = 0;
    return valid(pipe) && WriteFile(pipe, data, size, &written, NULL) && written == size;
}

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
    HANDLE ready = NULL, receipt = NULL, stop = NULL;
    HANDLE stdio[3];
    char frame[37] = "ZERO:";
    SIZE_T size = 0;
    STARTUPINFOEXW startup = {0};
    PROCESS_INFORMATION child = {0};
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    BOOL initialized = FALSE;
    BOOL published = FALSE;

    if (argc < 7 || wcslen(argv[5]) != 32) return result;
    for (int i = 0; i < 32; ++i) {
        wchar_t c = argv[5][i];
        if (!(c >= L'0' && c <= L'9') && !(c >= L'a' && c <= L'f')) return result;
        frame[5+i] = (char)c;
    }
    BOOL separate_argv0 = wcscmp(argv[6], L"--verifier-argv0") == 0;
    if (separate_argv0 && argc < 9) return result;
    parent = OpenProcess(SYNCHRONIZE | PROCESS_DUP_HANDLE, FALSE, wcstoul(argv[1], NULL, 10));
    if (!valid(parent) || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT ||
        !import_pipe(parent, argv[2], &ready) || !import_pipe(parent, argv[3], &receipt) ||
        !import_pipe(parent, argv[4], &stop)) goto cleanup;
    job = CreateJobObjectW(NULL, NULL);
    if (!valid(job)) goto cleanup;
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        goto cleanup;

    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdio[0] = GetStdHandle(STD_INPUT_HANDLE);
    startup.StartupInfo.hStdOutput = stdio[1] = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.StartupInfo.hStdError = stdio[2] = GetStdHandle(STD_ERROR_HANDLE);
    if (!valid(stdio[0]) || !valid(stdio[1]) || !valid(stdio[2])) goto cleanup;
    InitializeProcThreadAttributeList(NULL, 2, 0, &size);
    startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    if (!startup.lpAttributeList) goto cleanup;
    initialized = InitializeProcThreadAttributeList(startup.lpAttributeList, 2, 0, &size);
    if (!initialized ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &job, sizeof(job), NULL, NULL) ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   stdio, sizeof(stdio), NULL, NULL))
        goto cleanup;

    /* An optional proxy name affects argv only, never the actual image. */
    wchar_t *command = GetCommandLineW();
    for (int i = 0; i < (separate_argv0 ? 8 : 6); ++i) command = skip_arg(command);
    if (!CreateProcessW(argv[separate_argv0 ? 7 : 6], command, NULL, NULL, TRUE,
                        CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, NULL, NULL,
                        &startup.StartupInfo, &child))
        goto cleanup;
    CloseHandle(child.hThread);
    published = publish(ready, &child.dwProcessId, sizeof(child.dwProcessId));
    if (published) {
        HANDLE owners[] = {child.hProcess, parent};
        DWORD reason;
        do {
            reason = WaitForMultipleObjects(2, owners, FALSE, 10);
        } while (reason == WAIT_TIMEOUT && PeekNamedPipe(stop, NULL, 0, NULL, NULL, NULL));
        DWORD status;
        if (reason == WAIT_OBJECT_0 && GetExitCodeProcess(child.hProcess, &status))
            result = (int)status;
        else if (reason == WAIT_TIMEOUT)
            result = 1;
    }
    CloseHandle(child.hProcess);

cleanup:
    if (!published) {
        DWORD no_pid = 0;
        publish(ready, &no_pid, sizeof(no_pid));
    }
    if (valid(job)) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        /* Exit status belongs to the launched program. A separate receipt
           proves the job actually reached zero before the launcher exited. */
        if (TerminateJobObject(job, 1)) {
            while (QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                             &accounting, sizeof(accounting), NULL)) {
                if (accounting.ActiveProcesses != 0) {
                    Sleep(1);
                    continue;
                }
                publish(receipt, frame, sizeof(frame));
                break;
            }
        }
        CloseHandle(job);
    }
    if (initialized) DeleteProcThreadAttributeList(startup.lpAttributeList);
    if (startup.lpAttributeList) HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
    if (valid(ready)) CloseHandle(ready);
    if (valid(receipt)) CloseHandle(receipt);
    if (valid(stop)) CloseHandle(stop);
    if (valid(parent)) CloseHandle(parent);
    return result;
}
