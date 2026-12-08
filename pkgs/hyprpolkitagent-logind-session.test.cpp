// Exercise the production sdbus-c++ logind resolver against a mock logind
// on a private D-Bus daemon. No host Polkit registration, GUI, passwords, or
// system activation.
#include "src/core/LogindSession.hpp"
#include "src/core/PolkitReRegistration.hpp"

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

void setupLogindObjects(sdbus::IConnection& conn, const std::string& scenario, uint32_t& recordedPid,
                        std::unique_ptr<sdbus::IObject>& mgr, std::unique_ptr<sdbus::IObject>& sessionObj,
                        std::unique_ptr<sdbus::IObject>& userObj) {
    mgr = sdbus::createObject(conn, sdbus::ObjectPath{"/org/freedesktop/login1"});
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

    sessionObj = sdbus::createObject(conn, sdbus::ObjectPath{"/org/freedesktop/login1/session/test"});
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

    userObj = sdbus::createObject(conn, sdbus::ObjectPath{"/org/freedesktop/login1/user/test"});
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
}

int runMockServer(const std::string& scenario) {
    try {
        if (scenario == "property-wrong-type") {
            return runPropertyWrongTypeServer();
        }

        uint32_t recordedPid = 0;
        auto conn = sdbus::createSystemBusConnection(sdbus::ServiceName{"org.freedesktop.login1"});
        std::unique_ptr<sdbus::IObject> mgr;
        std::unique_ptr<sdbus::IObject> sessionObj;
        std::unique_ptr<sdbus::IObject> userObj;
        setupLogindObjects(*conn, scenario, recordedPid, mgr, sessionObj, userObj);

        std::cout << "READY\n" << std::flush;
        conn->enterEventLoop();
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "Mock server failed on scenario '" << scenario << "': " << e.what() << "\n";
        return 1;
    }
}

int runPolkitMockServer(const std::string& scenario) {
    try {
        uint32_t recordedPid = 0;
        auto loginConn = sdbus::createSystemBusConnection(sdbus::ServiceName{"org.freedesktop.login1"});
        std::unique_ptr<sdbus::IObject> mgr;
        std::unique_ptr<sdbus::IObject> sessionObj;
        std::unique_ptr<sdbus::IObject> userObj;
        setupLogindObjects(*loginConn, scenario, recordedPid, mgr, sessionObj, userObj);
        loginConn->enterEventLoopAsync();

        std::vector<std::string> registrations;
        auto polkitConn = sdbus::createSystemBusConnection(sdbus::ServiceName{"org.freedesktop.PolicyKit1"});
        auto authObj = sdbus::createObject(*polkitConn, sdbus::ObjectPath{"/org/freedesktop/PolicyKit1/Authority"});
        authObj->addVTable(
            sdbus::registerMethod("RegisterAuthenticationAgent")
                .implementedAs([&](sdbus::Struct<std::string, std::map<std::string, sdbus::Variant>> subject,
                                   std::string /*locale*/, std::string objectPath) {
                    std::string sid;
                    const auto& dict = subject.get<1>();
                    if (auto it = dict.find("session-id"); it != dict.end() && it->second.containsValueOfType<std::string>()) {
                        sid = it->second.get<std::string>();
                    }
                    registrations.push_back(sid + "|" + objectPath);
                }))
            .forInterface("org.freedesktop.PolicyKit1.Authority");
        authObj->addVTable(
            sdbus::registerMethod("GetRegistrations")
                .implementedAs([&]() -> std::vector<std::string> {
                    return registrations;
                }))
            .forInterface("org.freedesktop.PolicyKit1.Test");

        std::cout << "READY\n" << std::flush;
        polkitConn->enterEventLoop();
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "Polkit mock server failed on scenario '" << scenario << "': " << e.what() << "\n";
        return 1;
    }
}

} // namespace

int main(int argc, char** argv) {
    if (argc == 3 && std::string{argv[1]} == "--serve") {
        return runMockServer(argv[2]);
    }
    if (argc == 3 && std::string{argv[1]} == "--serve-polkit") {
        return runPolkitMockServer(argv[2]);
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

        struct PolkitScenario {
            std::string logindScenario;
            bool expectRegister;
        };
        const std::vector<PolkitScenario> polkitScenarios = {
            {"success", true},
            {"lookup-error", false},
            {"user-display-session-id-mismatch", false},
        };

        for (const auto& sc : polkitScenarios) {
            auto conn = sdbus::createSystemBusConnection();
            const std::string objectPath = "/org/hyprland/PolicyKit1/AuthenticationAgent";
            SPolkitWatchState state{"stale-session", objectPath, {}, false};
            bool sawPolkitOwner = false;
            std::string observedOwner;

            auto dbusProxy = watchPolkitNameOwnerChanged(*conn, state, static_cast<uint32_t>(getpid()));
            auto observerProxy = sdbus::createProxy(*conn, sdbus::ServiceName{"org.freedesktop.DBus"}, sdbus::ObjectPath{"/org/freedesktop/DBus"});
            observerProxy->uponSignal("NameOwnerChanged")
                .onInterface("org.freedesktop.DBus")
                .call([&](const std::string& name, const std::string& /*oldOwner*/, const std::string& newOwner) {
                    if (name == "org.freedesktop.PolicyKit1" && !newOwner.empty()) {
                        sawPolkitOwner = true;
                        observedOwner = newOwner;
                    }
                });
            while (conn->processPendingEvent()) {}

            int pipefd[2];
            if (pipe(pipefd) != 0) {
                return 5;
            }
            pid_t child = fork();
            if (child < 0) {
                return 5;
            }
            if (child == 0) {
                close(pipefd[0]);
                dup2(pipefd[1], STDOUT_FILENO);
                close(pipefd[1]);
                execl(argv[0], argv[0], "--serve-polkit", sc.logindScenario.c_str(), nullptr);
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
                return 5;
            }

            for (int i = 0; i < 100 && !sawPolkitOwner; ++i) {
                while (conn->processPendingEvent()) {}
                if (!sawPolkitOwner) {
                    usleep(10000);
                }
            }
            while (conn->processPendingEvent()) {}

            std::vector<std::string> regs;
            auto polkitProxy = sdbus::createProxy(*conn, sdbus::ServiceName{"org.freedesktop.PolicyKit1"},
                                                  sdbus::ObjectPath{"/org/freedesktop/PolicyKit1/Authority"});
            polkitProxy->callMethod("GetRegistrations").onInterface("org.freedesktop.PolicyKit1.Test").storeResultsTo(regs);

            if (handlePolkitNameOwnerChanged(*conn, state, static_cast<uint32_t>(getpid()),
                                             "org.freedesktop.PolicyKit1", "")) {
                kill(child, SIGKILL);
                waitpid(child, nullptr, 0);
                std::cerr << "Empty newOwner unexpectedly triggered registration\n";
                return 6;
            }

            if (sc.expectRegister) {
                // Redundant callback for the same bus owner must not re-register.
                if (handlePolkitNameOwnerChanged(*conn, state, static_cast<uint32_t>(getpid()),
                                                 "org.freedesktop.PolicyKit1", observedOwner)) {
                    kill(child, SIGKILL);
                    waitpid(child, nullptr, 0);
                    std::cerr << "Same-owner callback unexpectedly triggered duplicate registration\n";
                    return 6;
                }
            }

            kill(child, SIGKILL);
            waitpid(child, nullptr, 0);

            if (!sawPolkitOwner) {
                std::cerr << "Did not observe NameOwnerChanged for org.freedesktop.PolicyKit1 on " << sc.logindScenario << "\n";
                return 6;
            }
            if (sc.expectRegister) {
                const std::string expected = std::to_string(getpid());
                if (state.sessionId != expected || state.registeredOwner != observedOwner ||
                    regs.size() != 1 || regs[0] != expected + "|" + objectPath) {
                    std::cerr << "Polkit re-registration failed on " << sc.logindScenario
                              << " (sessionId='" << state.sessionId << "', regs=" << regs.size() << ")\n";
                    return 7;
                }
            } else {
                if (!state.sessionId.empty() || !state.registeredOwner.empty() || !regs.empty()) {
                    std::cerr << "Polkit re-registration did not fail closed on " << sc.logindScenario
                              << " (sessionId='" << state.sessionId << "', regs=" << regs.size() << ")\n";
                    return 8;
                }
            }
        }

        // Verify initAndWatchPolkitAgent subscribes first and suppresses redundant
        // activation callback while still catching a subsequent authority restart.
        {
            auto conn = sdbus::createSystemBusConnection();
            const std::string objectPath = "/org/hyprland/PolicyKit1/AuthenticationAgent";
            SPolkitWatchState state{std::to_string(getpid()), objectPath, {}, false};
            std::unique_ptr<sdbus::IProxy> dbusProxy;
            dbusProxy = watchPolkitNameOwnerChanged(*conn, state, static_cast<uint32_t>(getpid()));
            while (conn->processPendingEvent()) {}

            int pipefd[2];
            if (pipe(pipefd) != 0) {
                return 9;
            }
            pid_t child1 = fork();
            if (child1 < 0) {
                close(pipefd[0]);
                close(pipefd[1]);
                return 9;
            }
            if (child1 == 0) {
                close(pipefd[0]);
                dup2(pipefd[1], STDOUT_FILENO);
                close(pipefd[1]);
                execl(argv[0], argv[0], "--serve-polkit", "success", nullptr);
                _exit(127);
            }
            close(pipefd[1]);
            std::string ready;
            char ch = 0;
            while (read(pipefd[0], &ch, 1) == 1) {
                ready.push_back(ch);
                if (ch == '\n') break;
            }
            close(pipefd[0]);
            if (ready != "READY\n") {
                kill(child1, SIGKILL);
                waitpid(child1, nullptr, 0);
                return 9;
            }

            // Simulate D-Bus activation occurring during initial registration.
            if (!registerPolkitAuthenticationAgent(*conn, state.sessionId, state.objectPath)) {
                kill(child1, SIGKILL);
                waitpid(child1, nullptr, 0);
                return 9;
            }
            state.skipNextActivation = true;
            for (int i = 0; i < 100 && state.skipNextActivation; ++i) {
                while (conn->processPendingEvent()) {}
                if (state.skipNextActivation) {
                    usleep(10000);
                }
            }
            while (conn->processPendingEvent()) {}

            std::vector<std::string> regs;
            auto polkitProxy = sdbus::createProxy(*conn, sdbus::ServiceName{"org.freedesktop.PolicyKit1"},
                                                  sdbus::ObjectPath{"/org/freedesktop/PolicyKit1/Authority"});
            polkitProxy->callMethod("GetRegistrations").onInterface("org.freedesktop.PolicyKit1.Test").storeResultsTo(regs);
            kill(child1, SIGKILL);
            waitpid(child1, nullptr, 0);

            if (state.skipNextActivation || state.registeredOwner.empty() || regs.size() != 1) {
                std::cerr << "Activation deduplication failed (skip=" << state.skipNextActivation
                          << ", regs=" << regs.size() << ")\n";
                return 10;
            }
        }

        std::cout << "Polkit NameOwnerChanged re-registration passed (valid + fail-closed).\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "Test client failed: " << e.what() << "\n";
        return 1;
    }
}
