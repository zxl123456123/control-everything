#include "overlay.h"

#include <cstdint>
#include <utility>

namespace screen_cover {
namespace {

struct PanelTarget {
    HWND window;
    UINT message;
};

constexpr int kOwnerOffset = 0;
constexpr int kMessageOffset = static_cast<int>(sizeof(LONG_PTR));

bool CanSplit(const RECT& bounds) {
    return static_cast<std::int64_t>(bounds.right) - bounds.left >= 2 && bounds.bottom > bounds.top;
}

std::array<RECT, 2> Split(const RECT& bounds) {
    const auto width = static_cast<std::int64_t>(bounds.right) - bounds.left;
    const auto middle = static_cast<LONG>(bounds.left + width / 2);
    return {{{bounds.left, bounds.top, middle, bounds.bottom},
             {middle, bounds.top, bounds.right, bounds.bottom}}};
}

bool PlacePanel(HWND panel, const RECT& bounds) {
    return SetWindowPos(panel, HWND_TOPMOST, bounds.left, bounds.top,
                        bounds.right - bounds.left, bounds.bottom - bounds.top,
                        SWP_NOACTIVATE | SWP_SHOWWINDOW) != FALSE;
}

LRESULT CALLBACK PanelProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case WM_NCCREATE: {
        const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
        const auto* target = static_cast<const PanelTarget*>(create->lpCreateParams);
        SetWindowLongPtrW(window, kOwnerOffset, reinterpret_cast<LONG_PTR>(target->window));
        SetWindowLongPtrW(window, kMessageOffset, static_cast<LONG_PTR>(target->message));
        return TRUE;
    }
    case WM_MOUSEACTIVATE:
        return MA_NOACTIVATE;
    case WM_LBUTTONUP:
    case WM_RBUTTONUP:
        PostMessageW(reinterpret_cast<HWND>(GetWindowLongPtrW(window, kOwnerOffset)),
                     static_cast<UINT>(GetWindowLongPtrW(window, kMessageOffset)), 0,
                     reinterpret_cast<LPARAM>(window));
        return 0;
    case WM_PAINT: {
        PAINTSTRUCT paint{};
        const HDC dc = BeginPaint(window, &paint);
        FillRect(dc, &paint.rcPaint, static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
        EndPaint(window, &paint);
        return 0;
    }
    case WM_CLOSE:
        return 0;
    default:
        return DefWindowProcW(window, message, wParam, lParam);
    }
}

}  // namespace

OverlayController::OverlayController(OverlayOps ops) : ops_(std::move(ops)) {}

OverlayController::~OverlayController() {
    Release();
}

bool OverlayController::Apply(const std::vector<DisplayGroup>& groups) {
    if (groups.empty() || active()) {
        return false;
    }

    std::vector<CoveredGroup> pending;
    pending.reserve(groups.size());
    for (const auto& group : groups) {
        if (!group.selectable || !CanSplit(group.bounds)) {
            return false;
        }
        pending.push_back({group.devicePaths, {}});
    }
    if ((holdingPower_ && !Release()) || !ops_.acquirePower()) {
        return false;
    }

    holdingPower_ = true;
    covered_ = std::move(pending);
    for (std::size_t index = 0; index < groups.size(); ++index) {
        const auto bounds = Split(groups[index].bounds);
        auto& panels = covered_[index].panels;
        for (std::size_t part = 0; part < panels.size(); ++part) {
            panels[part] = ops_.create(bounds[part]);
            if (!panels[part]) {
                Release();
                return false;
            }
        }
    }
    return true;
}

bool OverlayController::Reconcile(const DisplayTopology& topology) {
    bool allRetained = true;
    for (auto current = covered_.begin(); current != covered_.end();) {
        const auto* group = FindSelectableGroup(topology, current->devicePaths);
        if (group && CanSplit(group->bounds)) {
            const auto bounds = Split(group->bounds);
            if (ops_.move(current->panels[0], bounds[0]) && ops_.move(current->panels[1], bounds[1])) {
                ++current;
                continue;
            }
        }
        DestroyPanels(*current);
        current = covered_.erase(current);
        allRetained = false;
    }
    if (covered_.empty()) {
        const bool released = Release();
        return allRetained && released;
    }
    return allRetained;
}

bool OverlayController::Release() {
    for (const auto& group : covered_) {
        DestroyPanels(group);
    }
    covered_.clear();
    if (!holdingPower_) {
        return true;
    }
    const bool released = ops_.releasePower();
    holdingPower_ = !released;
    return released;
}

bool OverlayController::active() const {
    return !covered_.empty();
}

std::size_t OverlayController::groupCount() const {
    return covered_.size();
}

void OverlayController::DestroyPanels(const CoveredGroup& group) {
    for (const HWND panel : group.panels) {
        if (panel) {
            ops_.destroy(panel);
        }
    }
}

bool RegisterOverlayClass(HINSTANCE instance) {
    WNDCLASSEXW definition{};
    definition.cbSize = sizeof(definition);
    definition.cbWndExtra = kMessageOffset + static_cast<int>(sizeof(LONG_PTR));
    definition.lpfnWndProc = PanelProc;
    definition.hInstance = instance;
    definition.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    definition.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
    definition.lpszClassName = kOverlayClassName;
    return RegisterClassExW(&definition) != 0;
}

OverlayOps WindowOverlayOps(HINSTANCE instance, HWND mainWindow, UINT requestUnlockMessage) {
    return {
        [] {
            return SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) != 0;
        },
        [] { return SetThreadExecutionState(ES_CONTINUOUS) != 0; },
        [instance, mainWindow, requestUnlockMessage](const RECT& bounds) {
            PanelTarget target{mainWindow, requestUnlockMessage};
            const HWND panel = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                                               kOverlayClassName, L"", WS_POPUP,
                                               bounds.left, bounds.top, bounds.right - bounds.left,
                                               bounds.bottom - bounds.top, nullptr, nullptr,
                                               instance, &target);
            if (panel && !PlacePanel(panel, bounds)) {
                DestroyWindow(panel);
                return static_cast<HWND>(nullptr);
            }
            return panel;
        },
        PlacePanel,
        [](HWND panel) { DestroyWindow(panel); },
    };
}

}  // namespace screen_cover
