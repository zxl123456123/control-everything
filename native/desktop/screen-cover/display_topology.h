#pragma once

#include <windows.h>

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace screen_cover {

struct ActivePath {
    std::uint64_t adapter;
    std::uint32_t target;
    std::wstring devicePath;
    std::wstring name;
    std::wstring gdiName;
};

struct DesktopRegion {
    std::wstring gdiName;
    RECT bounds;
    bool primary;
};

struct DisplayGroup {
    std::vector<std::wstring> devicePaths;
    std::vector<std::wstring> names;
    RECT bounds;
    bool primary;
    bool selectable;
};

struct DisplayTopology {
    std::size_t activeCount;
    std::vector<DisplayGroup> groups;
};

std::optional<DisplayTopology> ReadDisplayTopology();
DisplayTopology BuildDisplayTopology(const std::vector<ActivePath>& paths,
                                     const std::vector<DesktopRegion>& regions);
const DisplayGroup* FindSelectableGroup(const DisplayTopology& topology,
                                        const std::vector<std::wstring>& devicePaths);

}  // namespace screen_cover
