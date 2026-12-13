#pragma once

#include "display_topology.h"

#include <array>
#include <functional>
#include <string>
#include <vector>

namespace screen_cover {

inline constexpr wchar_t kOverlayClassName[] = L"ControlEverything.ScreenCover.Mask";

struct OverlayOps {
    std::function<bool()> acquirePower;
    std::function<bool()> releasePower;
    std::function<HWND(const RECT&)> create;
    std::function<bool(HWND, const RECT&)> move;
    std::function<void(HWND)> destroy;
};

class OverlayController {
public:
    explicit OverlayController(OverlayOps ops);
    ~OverlayController();
    OverlayController(const OverlayController&) = delete;
    OverlayController& operator=(const OverlayController&) = delete;

    bool Apply(const std::vector<DisplayGroup>& groups);
    bool Reconcile(const DisplayTopology& topology);
    bool Release();
    bool active() const;
    std::size_t groupCount() const;

private:
    struct CoveredGroup {
        std::vector<std::wstring> devicePaths;
        std::array<HWND, 2> panels{};
    };

    void DestroyPanels(const CoveredGroup& group);

    OverlayOps ops_;
    std::vector<CoveredGroup> covered_;
    bool holdingPower_ = false;
};

bool RegisterOverlayClass(HINSTANCE instance);
OverlayOps WindowOverlayOps(HINSTANCE instance, HWND mainWindow, UINT requestUnlockMessage);

}  // namespace screen_cover
