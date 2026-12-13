#include "display_topology.h"
#include "overlay.h"
#include "password.h"

#include <algorithm>
#include <cstdint>
#include <iostream>
#include <string>
#include <utility>
#include <vector>

namespace {

using namespace screen_cover;

class Checks {
public:
    void Check(bool condition, const char* label) {
        std::cout << (condition ? "PASS " : "FAIL ") << label << '\n';
        failures_ += condition ? 0 : 1;
    }

    int Result() const { return failures_ == 0 ? 0 : 1; }

private:
    int failures_ = 0;
};

bool SameRect(const RECT& first, const RECT& second) {
    return first.left == second.left && first.top == second.top &&
           first.right == second.right && first.bottom == second.bottom;
}

void CheckTopology(Checks& checks) {
    const RECT leftBounds{-501, -200, 0, 701};
    const RECT centerBounds{0, 0, 1920, 1080};
    const RECT rightBounds{1920, -120, 3000, 1800};
    const DesktopRegion leftRegion{L"DISPLAY_LEFT", leftBounds, false};
    const DesktopRegion centerRegion{L"DISPLAY_CENTER", centerBounds, true};
    const DesktopRegion rightRegion{L"DISPLAY_RIGHT", rightBounds, false};
    const ActivePath left{1, 1, L"device-left", L"Same Model", leftRegion.gdiName};
    const ActivePath center{1, 2, L"device-center", L"Same Model", centerRegion.gdiName};
    const ActivePath right{2, 1, L"device-right", L"Same Model", rightRegion.gdiName};
    const auto expanded = BuildDisplayTopology({left, center, left, right},
                                               {rightRegion, leftRegion, centerRegion});
    checks.Check(expanded.activeCount == 3 && expanded.groups.size() == 3,
                 "count physical outputs by adapter and target, deduplicating repeated paths");
    const auto* leftGroup = FindSelectableGroup(expanded, {L"DEVICE-LEFT"});
    const auto* centerGroup = FindSelectableGroup(expanded, {center.devicePath});
    const auto* rightGroup = FindSelectableGroup(expanded, {right.devicePath});
    checks.Check(leftGroup && centerGroup && rightGroup && SameRect(leftGroup->bounds, leftBounds) &&
                     SameRect(centerGroup->bounds, centerBounds) && SameRect(rightGroup->bounds, rightBounds),
                 "match three same-name active outputs independently by source and geometry");

    auto clone = right;
    clone.gdiName = leftRegion.gdiName;
    const auto mirrored = BuildDisplayTopology({left, center, clone}, {leftRegion, centerRegion});
    const auto* mirrorGroup = FindSelectableGroup(mirrored, {clone.devicePath, left.devicePath});
    checks.Check(mirrored.activeCount == 3 && mirrored.groups.size() == 2 && mirrorGroup &&
                     SameRect(mirrorGroup->bounds, leftBounds) &&
                     !FindSelectableGroup(mirrored, {left.devicePath}) &&
                     !FindSelectableGroup(mirrored, {left.devicePath, clone.devicePath, clone.devicePath}),
                 "require the complete unique member set when the outputs share a desktop image");

    auto withoutPath = left;
    withoutPath.devicePath.clear();
    const auto missing = BuildDisplayTopology({withoutPath, center}, {leftRegion, centerRegion});
    const auto missingAgain = BuildDisplayTopology({center, withoutPath}, {centerRegion, leftRegion});
    const auto afterHotplug = BuildDisplayTopology({clone, center, withoutPath}, {leftRegion, centerRegion});
    checks.Check(missing.activeCount == 2 && missingAgain.activeCount == 2 &&
                     !FindSelectableGroup(missing, {L""}) && !FindSelectableGroup(missingAgain, {L""}) &&
                     std::count_if(missing.groups.begin(), missing.groups.end(),
                                   [](const auto& group) { return group.selectable; }) == 1 &&
                     std::count_if(missingAgain.groups.begin(), missingAgain.groups.end(),
                                   [](const auto& group) { return group.selectable; }) == 1,
                 "count an unidentified target while keeping it unselectable after another scan");
    checks.Check(afterHotplug.activeCount == 3 && !FindSelectableGroup(afterHotplug, {clone.devicePath}) &&
                     FindSelectableGroup(afterHotplug, {center.devicePath}),
                 "reject the changed clone group when a member has no device path");

    auto changedPath = left;
    changedPath.gdiName = L"UNRESOLVED_DISPLAY";
    const auto unmapped = BuildDisplayTopology({changedPath, center}, {leftRegion, centerRegion});
    checks.Check(unmapped.activeCount == 2 && !FindSelectableGroup(unmapped, {left.devicePath}) &&
                     FindSelectableGroup(unmapped, {center.devicePath}),
                 "count an unmapped output without using position to select it");

    auto conflicted = right;
    conflicted.devicePath = left.devicePath;
    const auto conflict = BuildDisplayTopology({left, conflicted}, {leftRegion, rightRegion});
    checks.Check(conflict.activeCount == 2 && !FindSelectableGroup(conflict, {left.devicePath}),
                 "reject conflicting device paths within a single snapshot");
}

void CheckCredential(Checks& checks) {
    std::vector<std::uint8_t> record;
    bool acceptWrites = true;
    CredentialIo memory{
        [&](auto& output) {
            output = record;
            return record.empty() ? CredentialStatus::Missing : CredentialStatus::Ready;
        },
        [&](const auto& input) {
            if (acceptWrites) record = input;
            return acceptWrites;
        },
    };

    const std::wstring password = L"合成密码 A!92";
    const std::wstring replacement = L"合成替换 B!26";
    PasswordStore store(memory);
    checks.Check(store.Load() == CredentialStatus::Missing && !store.Set(L"") && !store.Verify(password),
                 "require a nonempty credential at first use");
    checks.Check(store.Set(password) && store.Verify(password) && !store.Verify(replacement) &&
                     record.size() == 49 && record.front() == 1,
                 "verify Unicode password and persist the expected versioned record");
    const auto previous = record;
    PasswordStore reopened(memory);
    checks.Check(reopened.Load() == CredentialStatus::Ready && reopened.Verify(password),
                 "load a stored credential and verify the same Unicode password");
    acceptWrites = false;
    checks.Check(!reopened.Set(replacement) && record == previous && reopened.Verify(password) &&
                     !reopened.Verify(replacement),
                 "keep the previous verifier when persisting a replacement fails");
    if (!record.empty()) record[0] = 42;
    PasswordStore badRecord(memory);
    checks.Check(badRecord.Load() == CredentialStatus::Error && !badRecord.Verify(password),
                 "reject invalid credential records without password fallback");
}

class OverlayProbe {
public:
    int acquireCalls = 0;
    int releaseCalls = 0;
    std::size_t failedCreate = 0;
    std::vector<RECT> created;
    std::vector<std::pair<HWND, RECT>> moved;
    std::vector<HWND> destroyed;

    static HWND Window(std::size_t id) { return reinterpret_cast<HWND>(static_cast<UINT_PTR>(id)); }

    OverlayOps Operations() {
        return OverlayOps{
            [&] { ++acquireCalls; return true; },
            [&] { ++releaseCalls; return true; },
            [&](const RECT& rect) -> HWND {
                created.push_back(rect);
                return created.size() == failedCreate ? nullptr : Window(created.size());
            },
            [&](HWND window, const RECT& rect) { moved.emplace_back(window, rect); return true; },
            [&](HWND window) { destroyed.push_back(window); },
        };
    }
};

void CheckOverlay(Checks& checks) {
    const DisplayGroup left{{L"device-left"}, {L"Left"}, RECT{-501, -200, 0, 701}, false, true};
    const DisplayGroup other{{L"device-other"}, {L"Other"}, RECT{0, 0, 1920, 1080}, true, true};
    OverlayProbe failed;
    failed.failedCreate = 2;
    OverlayController rollingBack(failed.Operations());
    checks.Check(!rollingBack.Apply({left}) && !rollingBack.active() && failed.acquireCalls == 1 &&
                     failed.releaseCalls == 1 && failed.destroyed == std::vector<HWND>{OverlayProbe::Window(1)},
                 "rollback the first panel and release power when the second panel fails");

    OverlayProbe successful;
    OverlayController covering(successful.Operations());
    const bool created = covering.Apply({left, other});
    checks.Check(created && covering.groupCount() == 2 && successful.acquireCalls == 1 &&
                     successful.created.size() == 4 &&
                     SameRect(successful.created[0], RECT{-501, -200, -251, 701}) &&
                     SameRect(successful.created[1], RECT{-251, -200, 0, 701}),
                 "split a negative-coordinate odd-width output without gaps or overlap");

    auto relocated = left;
    relocated.bounds = RECT{1920, -400, 3021, 1500};
    const bool unchangedSet = covering.Reconcile(DisplayTopology{1, {relocated}});
    checks.Check(!unchangedSet && covering.groupCount() == 1 && successful.moved.size() == 2 &&
                     successful.moved[0].first == OverlayProbe::Window(1) &&
                     successful.moved[1].first == OverlayProbe::Window(2) &&
                     SameRect(successful.moved[0].second, RECT{1920, -400, 2470, 1500}) &&
                     SameRect(successful.moved[1].second, RECT{2470, -400, 3021, 1500}) &&
                     successful.destroyed.size() == 2 && successful.releaseCalls == 0,
                 "move only the matching group's panels and remove a group absent from the new snapshot");

    const bool released = covering.Release();
    const bool secondRelease = covering.Release();
    checks.Check(released && secondRelease && !covering.active() && successful.destroyed.size() == 4 &&
                     successful.releaseCalls == 1,
                 "release the last active group once even if cleanup repeats");

    OverlayProbe unplugged;
    OverlayController lastGroup(unplugged.Operations());
    const bool started = lastGroup.Apply({left});
    const bool topologyChanged = lastGroup.Reconcile(DisplayTopology{0, {}});
    checks.Check(started && !topologyChanged && !lastGroup.active() && unplugged.destroyed.size() == 2 &&
                     unplugged.releaseCalls == 1,
                 "release power when refreshing the topology removes the last active group");
}

}  // namespace

int main() {
    Checks checks;
    CheckTopology(checks);
    CheckCredential(checks);
    CheckOverlay(checks);
    return checks.Result();
}
