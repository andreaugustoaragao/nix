// Exercise the production sdbus-c++ logind resolver against a mock logind
// on a private D-Bus daemon. No host Polkit registration, GUI, passwords, or
// system activation.
#include "src/core/LogindSession.hpp"

#include <cstdlib>
#include <cstring>
#include <iostream>
#include <sdbus-c++/sdbus-c++.h>
#include <string>
#include <sys/wait.h>
#include <systemd/sd-bus.h>
#include <unistd.h>
#include <vector>

namespace {

int handleWrongTypeManager(sd_bus_message* m, void* userdata, sd_bus_error*) {
    if (!sd_bus_message_is_method_call(m, "org.freedesktop.login1.Manager", "GetSessionByPID")) {
        return 0;
    }
    auto* recordedPid = static_cast<uint32_t*>(userdata);
    if (sd_bus_message_read(m, "u", recordedPid) < 0) {
        return 0;
    }
    return sd_bus_reply_method_return(m, "o", "/org/freedesktop/login1/session/test");
}

int handlePropertyWrongType(sd_bus_message* m, void* userdata, sd_bus_error*) {
    if (!sd_bus_message_is_method_call(m, "org.freedesktop.DBus.Properties", "Get")) {
        return 0;
    }
    const auto* recordedPid = static_cast<const uint32_t*>(userdata);
    const char* iface = nullptr;
    const char* prop = nullptr;
    if (sd_bus_message_read(m, "ss", &iface, &prop) < 0) {
        return 0;
    }
    if (std::strcmp(iface, "org.freedesktop.login1.Session") != 0 || std::strcmp(prop, "Id") != 0) {
        return sd_bus_reply_method_errorf(m, "org.freedesktop.DBus.Error.InvalidArgs", "fixture");
    }
    const std::string val = std::to_string(*recordedPid);
    return sd_bus_reply_method_return(m, "s", val.c_str());
}

int runPropertyWrongTypeServer() {
    sd_bus* bus = nullptr;
    uint32_t recordedPid = 0;
    if (sd_bus_open_system(&bus) < 0) {
        return 1;
    }
    if (sd_bus_add_object(bus, nullptr, "/org/freedesktop/login1",
                          handleWrongTypeManager, &recordedPid) < 0 ||
        sd_bus_add_object(bus, nullptr, "/org/freedesktop/login1/session/test",
                          handlePropertyWrongType, &recordedPid) < 0 ||
        sd_bus_request_name(bus, "org.freedesktop.login1", 0) < 0 ||
        sd_bus_flush(bus) < 0) {
        sd_bus_unref(bus);
        return 1;
    }

    std::cout << "READY\n" << std::flush;
    for (;;) {
        int r = sd_bus_process(bus, nullptr);
        if (r < 0) {
            break;
        }
        if (r > 0) {
            continue;
        }
        if (sd_bus_wait(bus, static_cast<uint64_t>(-1)) < 0) {
            break;
        }
    }
    sd_bus_unref(bus);
    return 0;
}

int runMockServer(const std::string& scenario) {
    try {
        if (scenario == "property-wrong-type") {
            return runPropertyWrongTypeServer();
        }

        uint32_t recordedPid = 0;
        auto conn = sdbus::createSystemBusConnection(sdbus::ServiceName{"org.freedesktop.login1"});
        auto mgr = sdbus::createObject(*conn, sdbus::ObjectPath{"/org/freedesktop/login1"});
        std::vector<sdbus::VTableItem> mgrVtable;

        if (scenario == "lookup-wrong-type") {
            mgrVtable.push_back(
                sdbus::registerMethod("GetSessionByPID")
                    .implementedAs([&](uint32_t pid) -> std::string {
                        recordedPid = pid;
                        return "not-an-object-path";
                    }));
        } else {
            mgrVtable.push_back(
                sdbus::registerMethod("GetSessionByPID")
                    .implementedAs([&](uint32_t pid) -> sdbus::ObjectPath {
                        if (scenario == "lookup-error") {
                            throw sdbus::Error{sdbus::Error::Name{"org.freedesktop.login1.InternalError"}, "fixture"};
                        }
                        if (scenario.rfind("user-", 0) == 0) {
                            throw sdbus::Error{sdbus::Error::Name{"org.freedesktop.login1.NoSessionForPID"}, "fixture"};
                        }
                        recordedPid = pid;
                        return sdbus::ObjectPath{"/org/freedesktop/login1/session/test"};
                    }));
        }

        if (scenario == "user-lookup-wrong-type") {
            mgrVtable.push_back(
                sdbus::registerMethod("GetUserByPID")
                    .implementedAs([&](uint32_t pid) -> std::string {
                        recordedPid = pid;
                        return "not-an-object-path";
                    }));
        } else {
            mgrVtable.push_back(
                sdbus::registerMethod("GetUserByPID")
                    .implementedAs([&](uint32_t pid) -> sdbus::ObjectPath {
                        if (scenario == "user-lookup-error") {
                            throw sdbus::Error{sdbus::Error::Name{"org.freedesktop.login1.NoSuchUser"}, "fixture"};
                        }
                        recordedPid = pid;
                        return sdbus::ObjectPath{"/org/freedesktop/login1/user/test"};
                    }));
        }

        mgr->addVTable(std::move(mgrVtable)).forInterface("org.freedesktop.login1.Manager");

        auto sessionObj = sdbus::createObject(*conn, sdbus::ObjectPath{"/org/freedesktop/login1/session/test"});
        if (scenario == "id-wrong-type") {
            sessionObj->addVTable(
                sdbus::registerProperty("Id")
                    .withGetter([&]() -> uint32_t { return 123; }))
                .forInterface("org.freedesktop.login1.Session");
        } else {
            sessionObj->addVTable(
                sdbus::registerProperty("Id")
                    .withGetter([&]() -> std::string {
                        if (scenario == "property-error" ||
                            scenario == "user-display-session-property-error") {
                            throw sdbus::Error{sdbus::Error::Name{"org.freedesktop.login1.NoSessionForPID"}, "fixture"};
                        }
                        if (scenario == "empty-id") {
                            return {};
                        }
                        if (scenario == "user-display-session-id-mismatch") {
                            return std::to_string(recordedPid + 1);
                        }
                        return std::to_string(recordedPid);
                    }))
                .forInterface("org.freedesktop.login1.Session");
        }

        auto userObj = sdbus::createObject(*conn, sdbus::ObjectPath{"/org/freedesktop/login1/user/test"});
        if (scenario == "user-display-wrong-type") {
            userObj->addVTable(
                sdbus::registerProperty("Display")
                    .withGetter([&]() -> std::string { return std::to_string(recordedPid); }))
                .forInterface("org.freedesktop.login1.User");
        } else if (scenario == "user-display-bad-sig") {
            userObj->addVTable(
                sdbus::registerProperty("Display")
                    .withGetter([&]() -> sdbus::Struct<uint32_t, uint32_t> {
                        return sdbus::Struct{uint32_t(1), uint32_t(2)};
                    }))
                .forInterface("org.freedesktop.login1.User");
        } else {
            userObj->addVTable(
                sdbus::registerProperty("Display")
                    .withGetter([&]() -> sdbus::Struct<std::string, sdbus::ObjectPath> {
                        if (scenario == "user-display-error") {
                            throw sdbus::Error{sdbus::Error::Name{"org.freedesktop.login1.NoSuchUser"}, "fixture"};
                        }
                        std::string dispId = (scenario == "user-display-empty-id")
                            ? std::string{}
                            : std::to_string(recordedPid);
                        sdbus::ObjectPath dispPath{
                            (scenario == "user-display-root-path")
                                ? std::string{"/"}
                                : std::string{"/org/freedesktop/login1/session/test"}
                        };
                        return sdbus::Struct{dispId, dispPath};
                    }))
                .forInterface("org.freedesktop.login1.User");
        }

        std::cout << "READY\n" << std::flush;
        conn->enterEventLoop();
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "Mock server failed on scenario '" << scenario << "': " << e.what() << "\n";
        return 1;
    }
}

} // namespace

int main(int argc, char** argv) {
    if (argc == 3 && std::string{argv[1]} == "--serve") {
        return runMockServer(argv[2]);
    }

    try {
        // A misleading environment session ID must never rescue a failed lookup.
        setenv("XDG_SESSION_ID", "untrusted-session", 1);
        {
            auto conn = sdbus::createSystemBusConnection();
            if (!logindSessionForProcess(*conn, static_cast<uint32_t>(getpid())).empty()) {
                return 2;
            }
        }

        const std::vector<std::string> scenarios = {
            "success",
            "lookup-error",
            "lookup-wrong-type",
            "property-error",
            "empty-id",
            "id-wrong-type",
            "property-wrong-type",
            "user-display-success",
            "user-lookup-error",
            "user-lookup-wrong-type",
            "user-display-error",
            "user-display-wrong-type",
            "user-display-bad-sig",
            "user-display-empty-id",
            "user-display-root-path",
            "user-display-session-property-error",
            "user-display-session-id-mismatch",
        };

        for (const auto& scenario : scenarios) {
            int pipefd[2];
            if (pipe(pipefd) != 0) {
                return 3;
            }
            pid_t child = fork();
            if (child < 0) {
                return 3;
            }
            if (child == 0) {
                close(pipefd[0]);
                dup2(pipefd[1], STDOUT_FILENO);
                close(pipefd[1]);
                execl(argv[0], argv[0], "--serve", scenario.c_str(), nullptr);
                _exit(127);
            }
            close(pipefd[1]);

            std::string ready;
            char ch = 0;
            while (read(pipefd[0], &ch, 1) == 1) {
                ready.push_back(ch);
                if (ch == '\n') {
                    break;
                }
            }
            close(pipefd[0]);
            if (ready != "READY\n") {
                kill(child, SIGKILL);
                waitpid(child, nullptr, 0);
                return 3;
            }

            auto conn = sdbus::createSystemBusConnection();
            const auto id = logindSessionForProcess(*conn, static_cast<uint32_t>(getpid()));
            const bool expected = (scenario == "success" || scenario == "user-display-success");
            const bool ok = expected ? (id == std::to_string(getpid())) : id.empty();

            kill(child, SIGKILL);
            waitpid(child, nullptr, 0);

            if (!ok) {
                std::cerr << "Resolver failed scenario: " << scenario << " (got '" << id << "')\n";
                return 4;
            }
        }

        std::cout << "Logind resolver passed: exact PID, user Display fallback, missing service, errors, types, empty ID.\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "Test client failed: " << e.what() << "\n";
        return 1;
    }
}
