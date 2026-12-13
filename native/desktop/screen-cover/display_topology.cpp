#include "display_topology.h"

#include <algorithm>

namespace screen_cover {
namespace {

bool SameName(const std::wstring& left, const std::wstring& right) {
    return left == right ||
           CompareStringOrdinal(left.data(), static_cast<int>(left.size()),
                                right.data(), static_cast<int>(right.size()), TRUE) == CSTR_EQUAL;
}

bool SameTarget(const ActivePath& left, const ActivePath& right) {
    return left.adapter == right.adapter && left.target == right.target;
}

const DesktopRegion* FindRegion(const std::wstring& gdiName,
                                const std::vector<DesktopRegion>& regions) {
    if (gdiName.empty()) {
        return nullptr;
    }

    const DesktopRegion* match = nullptr;
    for (const DesktopRegion& region : regions) {
        if (!SameName(region.gdiName, gdiName)) {
            continue;
        }
        if (match || region.bounds.right <= region.bounds.left ||
            region.bounds.bottom <= region.bounds.top) {
            return nullptr;
        }
        match = &region;
    }
    return match;
}

bool ContainsPath(const std::vector<std::wstring>& paths, const std::wstring& devicePath) {
    return std::any_of(paths.begin(), paths.end(), [&](const std::wstring& path) {
        return SameName(path, devicePath);
    });
}

std::uint64_t AdapterId(const LUID& luid) {
    return (static_cast<std::uint64_t>(static_cast<std::uint32_t>(luid.HighPart)) << 32) |
           luid.LowPart;
}

ActivePath ReadPath(const DISPLAYCONFIG_PATH_INFO& path) {
    ActivePath result{AdapterId(path.targetInfo.adapterId), path.targetInfo.id, {}, {}, {}};

    DISPLAYCONFIG_TARGET_DEVICE_NAME target{};
    target.header = {DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME, sizeof(target),
                     path.targetInfo.adapterId, path.targetInfo.id};
    if (DisplayConfigGetDeviceInfo(&target.header) == ERROR_SUCCESS) {
        result.devicePath = target.monitorDevicePath;
        result.name = target.monitorFriendlyDeviceName;
    }

    DISPLAYCONFIG_SOURCE_DEVICE_NAME source{};
    source.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, sizeof(source),
                     path.sourceInfo.adapterId, path.sourceInfo.id};
    if (DisplayConfigGetDeviceInfo(&source.header) == ERROR_SUCCESS) {
        result.gdiName = source.viewGdiDeviceName;
    }
    return result;
}

BOOL CALLBACK CollectRegion(HMONITOR monitor, HDC, LPRECT, LPARAM data) {
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (GetMonitorInfoW(monitor, &info)) {
        auto& regions = *reinterpret_cast<std::vector<DesktopRegion>*>(data);
        regions.push_back({info.szDevice, info.rcMonitor, (info.dwFlags & MONITORINFOF_PRIMARY) != 0});
    }
    return TRUE;
}

}  // namespace

DisplayTopology BuildDisplayTopology(const std::vector<ActivePath>& paths,
                                     const std::vector<DesktopRegion>& regions) {
    DisplayTopology topology{};
    std::vector<const ActivePath*> uniqueTargets;
    std::vector<const DesktopRegion*> ambiguousRegions;

    for (const ActivePath& path : paths) {
        const auto target = std::find_if(uniqueTargets.begin(), uniqueTargets.end(),
                                         [&](const ActivePath* previous) {
            return SameTarget(*previous, path);
        });
        if (target == uniqueTargets.end()) {
            uniqueTargets.push_back(&path);
        }
    }

    topology.activeCount = uniqueTargets.size();
    for (const ActivePath* path : uniqueTargets) {
        const DesktopRegion* region = FindRegion(path->gdiName, regions);
        bool sourceConflict = false;
        bool hasUniquePath = !path->devicePath.empty();
        for (const ActivePath& observation : paths) {
            if (SameTarget(*path, observation)) {
                hasUniquePath = hasUniquePath && SameName(path->devicePath, observation.devicePath);
                if (!SameName(path->gdiName, observation.gdiName)) {
                    sourceConflict = true;
                    const DesktopRegion* other = FindRegion(observation.gdiName, regions);
                    if (other) {
                        ambiguousRegions.push_back(other);
                    }
                }
            } else if (SameName(path->devicePath, observation.devicePath)) {
                hasUniquePath = false;
            }
        }

        if (sourceConflict && region) {
            ambiguousRegions.push_back(region);
            region = nullptr;
        }
        if (!region) {
            topology.groups.push_back({{path->devicePath}, {path->name}, {}, false, false});
            continue;
        }

        auto group = std::find_if(topology.groups.begin(), topology.groups.end(),
                                  [&](const DisplayGroup& candidate) {
            return EqualRect(&candidate.bounds, &region->bounds) != 0;
        });
        if (group == topology.groups.end()) {
            topology.groups.push_back({{path->devicePath}, {path->name}, region->bounds,
                                       region->primary, hasUniquePath});
        } else {
            group->devicePaths.push_back(path->devicePath);
            group->names.push_back(path->name);
            group->primary = group->primary || region->primary;
            group->selectable = group->selectable && hasUniquePath;
        }
    }

    for (DisplayGroup& group : topology.groups) {
        if (std::any_of(ambiguousRegions.begin(), ambiguousRegions.end(),
                        [&](const DesktopRegion* region) {
            return EqualRect(&group.bounds, &region->bounds) != 0;
        })) {
            group.selectable = false;
        }
    }
    return topology;
}

const DisplayGroup* FindSelectableGroup(const DisplayTopology& topology,
                                        const std::vector<std::wstring>& devicePaths) {
    if (devicePaths.empty()) {
        return nullptr;
    }
    for (auto path = devicePaths.begin(); path != devicePaths.end(); ++path) {
        if (path->empty() || std::any_of(devicePaths.begin(), path, [&](const std::wstring& previous) {
            return SameName(previous, *path);
        })) {
            return nullptr;
        }
    }

    const DisplayGroup* match = nullptr;
    for (const DisplayGroup& group : topology.groups) {
        if (group.selectable && group.devicePaths.size() == devicePaths.size() &&
            std::all_of(devicePaths.begin(), devicePaths.end(), [&](const std::wstring& path) {
                return ContainsPath(group.devicePaths, path);
            })) {
            if (match) {
                return nullptr;
            }
            match = &group;
        }
    }
    return match;
}

std::optional<DisplayTopology> ReadDisplayTopology() {
    constexpr unsigned attempts = 3;
    for (unsigned attempt = 0; attempt < attempts; ++attempt) {
        UINT32 pathCount = 0;
        UINT32 modeCount = 0;
        const LONG sizes = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount);
        if (sizes == ERROR_INSUFFICIENT_BUFFER) {
            continue;
        }
        if (sizes != ERROR_SUCCESS) {
            return std::nullopt;
        }

        std::vector<DISPLAYCONFIG_PATH_INFO> configurations(pathCount ? pathCount : 1);
        std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount ? modeCount : 1);
        const LONG status = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, configurations.data(),
                                               &modeCount, modes.data(), nullptr);
        if (status == ERROR_INSUFFICIENT_BUFFER) {
            continue;
        }
        if (status != ERROR_SUCCESS) {
            return std::nullopt;
        }

        std::vector<ActivePath> paths;
        paths.reserve(pathCount);
        for (UINT32 index = 0; index < pathCount; ++index) {
            paths.push_back(ReadPath(configurations[index]));
        }

        std::vector<DesktopRegion> regions;
        if (!EnumDisplayMonitors(nullptr, nullptr, CollectRegion, reinterpret_cast<LPARAM>(&regions))) {
            return std::nullopt;
        }
        return BuildDisplayTopology(paths, regions);
    }
    return std::nullopt;
}

}  // namespace screen_cover
