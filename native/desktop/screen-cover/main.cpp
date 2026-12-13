#include "display_topology.h"
#include "overlay.h"
#include "password.h"

#include <commctrl.h>
#include <dbt.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace screen_cover {
namespace {

constexpr wchar_t kMainClassName[] = L"ControlEverything.ScreenCover.Main";
constexpr wchar_t kIdentityClassName[] = L"ControlEverything.ScreenCover.Identity";
constexpr wchar_t kWindowTitle[] = L"多屏遮挡";
constexpr UINT kRequestUnlock = WM_APP + 1;
constexpr UINT_PTR kRefreshTimer = 1;
constexpr UINT_PTR kIdentityTimer = 2;
constexpr int kListId = 100;
constexpr int kIdentifyId = 101;
constexpr int kRefreshId = 102;
constexpr int kSetPasswordId = 103;
constexpr int kApplyId = 104;
constexpr int kUnlockId = 105;
constexpr int kCountId = 106;
constexpr int kPasswordId = 201;
constexpr int kConfirmId = 202;
constexpr int kMaxPasswordLength = 128;
using DeviceKeys = std::vector<std::vector<std::wstring>>;

int Scale(int pixels, UINT dpi) {
    return MulDiv(pixels, static_cast<int>(dpi), USER_DEFAULT_SCREEN_DPI);
}

HFONT MakeFont(UINT dpi, int size, int weight = FW_NORMAL) {
    return CreateFontW(-Scale(size, dpi), 0, 0, 0, weight, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                       OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH,
                       L"Segoe UI");
}

void SetFont(HWND control, HFONT font) {
    if (font) {
        SendMessageW(control, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
    }
}

HWND AddControl(HWND parent, const wchar_t* windowClass, const wchar_t* text, DWORD style,
                int id = 0, DWORD exStyle = 0) {
    const auto instance = reinterpret_cast<HINSTANCE>(GetWindowLongPtrW(parent, GWLP_HINSTANCE));
    return CreateWindowExW(exStyle, windowClass, text, WS_CHILD | WS_VISIBLE | style, 0, 0, 0, 0,
                           parent, reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)), instance, nullptr);
}

struct PasswordText {
    explicit PasswordText(HWND edit) : value(kMaxPasswordLength + 1, L'\0') {
        const int length = GetWindowTextW(edit, value.data(), kMaxPasswordLength + 1);
        value.resize(static_cast<std::size_t>(length));
    }

    ~PasswordText() {
        if (!value.empty()) {
            SecureZeroMemory(value.data(), value.size() * sizeof(wchar_t));
        }
    }

    std::wstring value;
};

class PasswordDialog {
public:
    PasswordDialog(PasswordStore& store, bool setting, HWND& activeWindow)
        : store_(store), setting_(setting), activeWindow_(activeWindow) {}

    INT_PTR Show(HINSTANCE instance, HWND owner, HWND anchor) {
        struct alignas(DWORD) Template {
            DLGTEMPLATE dialog;
            WORD menu;
            WORD windowClass;
            WORD title;
        } definition{};
        definition.dialog.style = WS_POPUP | WS_CAPTION | WS_SYSMENU | DS_MODALFRAME | DS_CENTER;
        definition.dialog.dwExtendedStyle = WS_EX_TOPMOST;
        definition.dialog.cx = 235;
        definition.dialog.cy = static_cast<short>(setting_ ? 152 : 125);
        anchor_ = anchor;
        return DialogBoxIndirectParamW(instance, &definition.dialog, owner, Dispatch,
                                      reinterpret_cast<LPARAM>(this));
    }

private:
    static INT_PTR CALLBACK Dispatch(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
        if (message == WM_INITDIALOG) {
            auto* dialog = reinterpret_cast<PasswordDialog*>(lParam);
            SetWindowLongPtrW(window, DWLP_USER, reinterpret_cast<LONG_PTR>(dialog));
            return dialog->Initialize(window);
        }
        auto* dialog = reinterpret_cast<PasswordDialog*>(GetWindowLongPtrW(window, DWLP_USER));
        return dialog ? dialog->OnMessage(window, message, wParam) : FALSE;
    }

    INT_PTR Initialize(HWND window) {
        activeWindow_ = window;
        SetWindowTextW(window, setting_ ? L"设置遮挡密码" : L"解除遮挡");
        title_ = AddControl(window, WC_STATICW, setting_ ? L"首次设置遮挡密码" : L"请输入遮挡密码", SS_LEFT);
        passwordLabel_ = AddControl(window, WC_STATICW, L"密码", SS_LEFT);
        password_ = AddControl(window, WC_EDITW, L"", WS_TABSTOP | ES_PASSWORD | ES_AUTOHSCROLL,
                               kPasswordId, WS_EX_CLIENTEDGE);
        if (setting_) {
            confirmLabel_ = AddControl(window, WC_STATICW, L"确认密码", SS_LEFT);
            confirm_ = AddControl(window, WC_EDITW, L"", WS_TABSTOP | ES_PASSWORD | ES_AUTOHSCROLL,
                                  kConfirmId, WS_EX_CLIENTEDGE);
        }
        feedback_ = AddControl(window, WC_STATICW, L"", SS_LEFT);
        okay_ = AddControl(window, WC_BUTTONW, setting_ ? L"保存密码" : L"解除遮挡", WS_TABSTOP | BS_DEFPUSHBUTTON, IDOK);
        cancel_ = AddControl(window, WC_BUTTONW, L"取消", WS_TABSTOP | BS_PUSHBUTTON, IDCANCEL);
        if (!title_ || !passwordLabel_ || !password_ || !feedback_ || !okay_ || !cancel_ ||
            (setting_ && (!confirmLabel_ || !confirm_))) {
            EndDialog(window, -1);
            return FALSE;
        }
        SendMessageW(window, DM_SETDEFID, IDOK, 0);
        for (const HWND edit : {password_, confirm_}) {
            if (edit) {
                SendMessageW(edit, EM_SETLIMITTEXT, kMaxPasswordLength, 0);
            }
        }

        const HWND placement = anchor_ && IsWindow(anchor_) ? anchor_ : window;
        const UINT dpi = GetDpiForWindow(placement);
        font_ = MakeFont(dpi, 14);
        titleFont_ = MakeFont(dpi, 18, FW_SEMIBOLD);
        for (const HWND control : {passwordLabel_, password_, confirmLabel_, confirm_, feedback_, okay_, cancel_}) {
            if (control) {
                SetFont(control, font_);
            }
        }
        SetFont(title_, titleFont_);

        RECT size{0, 0, Scale(390, dpi), Scale(setting_ ? 224 : 182, dpi)};
        const auto style = static_cast<DWORD>(GetWindowLongPtrW(window, GWL_STYLE));
        const auto exStyle = static_cast<DWORD>(GetWindowLongPtrW(window, GWL_EXSTYLE));
        AdjustWindowRectExForDpi(&size, style, FALSE, exStyle, dpi);
        const int width = size.right - size.left;
        const int height = size.bottom - size.top;
        MONITORINFO monitor{};
        monitor.cbSize = sizeof(monitor);
        const HMONITOR screen = MonitorFromWindow(placement, MONITOR_DEFAULTTONEAREST);
        if (GetMonitorInfoW(screen, &monitor)) {
            const RECT area = monitor.rcWork;
            SetWindowPos(window, HWND_TOPMOST, area.left + (area.right - area.left - width) / 2,
                         area.top + (area.bottom - area.top - height) / 2, width, height, 0);
        } else {
            SetWindowPos(window, HWND_TOPMOST, 0, 0, width, height, SWP_NOMOVE);
        }
        Layout(window);
        SetForegroundWindow(window);
        SetFocus(password_);
        return FALSE;
    }

    void Layout(HWND window) const {
        RECT client{};
        GetClientRect(window, &client);
        const UINT dpi = GetDpiForWindow(window);
        const int pad = Scale(20, dpi);
        const int right = client.right - pad;
        const int inputX = Scale(114, dpi);
        const int inputHeight = Scale(30, dpi);
        MoveWindow(title_, pad, Scale(17, dpi), right - pad, Scale(26, dpi), TRUE);
        MoveWindow(passwordLabel_, pad, Scale(66, dpi), Scale(88, dpi), Scale(22, dpi), TRUE);
        MoveWindow(password_, inputX, Scale(60, dpi), right - inputX, inputHeight, TRUE);
        if (setting_) {
            MoveWindow(confirmLabel_, pad, Scale(108, dpi), Scale(88, dpi), Scale(22, dpi), TRUE);
            MoveWindow(confirm_, inputX, Scale(102, dpi), right - inputX, inputHeight, TRUE);
        }
        MoveWindow(feedback_, pad, Scale(setting_ ? 145 : 103, dpi), right - pad, Scale(21, dpi), TRUE);
        const int buttonWidth = Scale(92, dpi);
        const int buttonsY = client.bottom - Scale(45, dpi);
        MoveWindow(cancel_, right - buttonWidth, buttonsY, buttonWidth, Scale(30, dpi), TRUE);
        MoveWindow(okay_, right - 2 * buttonWidth - Scale(10, dpi), buttonsY, buttonWidth, Scale(30, dpi), TRUE);
    }

    INT_PTR OnMessage(HWND window, UINT message, WPARAM wParam) {
        switch (message) {
        case WM_COMMAND:
            if (LOWORD(wParam) == IDOK) {
                Submit(window);
                return TRUE;
            }
            if (LOWORD(wParam) == IDCANCEL) {
                WipeFields();
                EndDialog(window, IDCANCEL);
                return TRUE;
            }
            return FALSE;
        case WM_CLOSE:
            WipeFields();
            EndDialog(window, IDCANCEL);
            return TRUE;
        case WM_DESTROY:
            activeWindow_ = nullptr;
            if (font_) {
                DeleteObject(font_);
            }
            if (titleFont_) {
                DeleteObject(titleFont_);
            }
            return FALSE;
        default:
            return FALSE;
        }
    }

    void WipeFields() const {
        for (const HWND edit : {password_, confirm_}) {
            if (edit) {
                SetWindowTextW(edit, L"");
                SendMessageW(edit, EM_EMPTYUNDOBUFFER, 0, 0);
            }
        }
    }

    void Submit(HWND window) {
        const PasswordText input(password_);
        const PasswordText confirmation(confirm_);
        WipeFields();
        const wchar_t* feedback = nullptr;
        if (input.value.empty()) {
            feedback = L"请输入密码。";
        } else if (setting_) {
            if (input.value != confirmation.value) {
                feedback = L"两次输入的密码不一致。";
            } else if (!store_.Set(input.value)) {
                feedback = L"无法保存密码，请重试。";
            }
        } else if (!store_.Verify(input.value)) {
            feedback = L"密码不正确，遮挡仍然开启。";
        }
        if (feedback) {
            SetWindowTextW(feedback_, feedback);
            SetFocus(password_);
        } else {
            EndDialog(window, IDOK);
        }
    }

    PasswordStore& store_;
    bool setting_;
    HWND& activeWindow_;
    HWND anchor_ = nullptr;
    HWND title_ = nullptr;
    HWND passwordLabel_ = nullptr;
    HWND password_ = nullptr;
    HWND confirmLabel_ = nullptr;
    HWND confirm_ = nullptr;
    HWND feedback_ = nullptr;
    HWND okay_ = nullptr;
    HWND cancel_ = nullptr;
    HFONT font_ = nullptr;
    HFONT titleFont_ = nullptr;
};

LRESULT CALLBACK IdentityProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case WM_NCCREATE: {
        const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
        return TRUE;
    }
    case WM_MOUSEACTIVATE:
        return MA_NOACTIVATE;
    case WM_NCHITTEST:
        return HTTRANSPARENT;
    case WM_PAINT: {
        PAINTSTRUCT paint{};
        const HDC dc = BeginPaint(window, &paint);
        RECT bounds{};
        GetClientRect(window, &bounds);
        const HBRUSH background = CreateSolidBrush(RGB(25, 44, 76));
        FillRect(dc, &bounds, background);
        DeleteObject(background);
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, RGB(255, 255, 255));
        const HFONT font = MakeFont(GetDpiForWindow(window), 44, FW_SEMIBOLD);
        const HGDIOBJ previous = font ? SelectObject(dc, font) : nullptr;
        const auto text = std::to_wstring(GetWindowLongPtrW(window, GWLP_USERDATA));
        DrawTextW(dc, text.c_str(), -1, &bounds, DT_SINGLELINE | DT_CENTER | DT_VCENTER | DT_NOPREFIX);
        if (font) {
            SelectObject(dc, previous);
            DeleteObject(font);
        }
        EndPaint(window, &paint);
        return 0;
    }
    default:
        return DefWindowProcW(window, message, wParam, lParam);
    }
}

bool RegisterIdentityClass(HINSTANCE instance) {
    WNDCLASSW definition{};
    definition.lpfnWndProc = IdentityProc;
    definition.hInstance = instance;
    definition.lpszClassName = kIdentityClassName;
    return RegisterClassW(&definition) != 0;
}

class MainWindow {
public:
    MainWindow(HINSTANCE instance, CredentialIo io) : instance_(instance), passwords_(std::move(io)) {}

    bool Create(int show) {
        WNDCLASSW definition{};
        definition.lpfnWndProc = Dispatch;
        definition.hInstance = instance_;
        definition.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        definition.hIcon = LoadIconW(nullptr, IDI_APPLICATION);
        definition.hbrBackground = GetSysColorBrush(COLOR_WINDOW);
        definition.lpszClassName = kMainClassName;
        if (!RegisterClassW(&definition)) {
            return false;
        }

        constexpr DWORD style = WS_OVERLAPPEDWINDOW & ~WS_MAXIMIZEBOX;
        const UINT dpi = GetDpiForSystem();
        RECT size{0, 0, Scale(585, dpi), Scale(452, dpi)};
        AdjustWindowRectExForDpi(&size, style, FALSE, 0, dpi);
        const HWND window = CreateWindowW(kMainClassName, kWindowTitle, style, CW_USEDEFAULT, CW_USEDEFAULT,
                                           size.right - size.left, size.bottom - size.top,
                                           nullptr, nullptr, instance_, this);
        if (!window) {
            return false;
        }
        ShowWindow(window, show);
        UpdateWindow(window);
        return true;
    }

private:
    static LRESULT CALLBACK Dispatch(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
        if (message == WM_NCCREATE) {
            const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
            auto* app = static_cast<MainWindow*>(create->lpCreateParams);
            app->window_ = window;
            SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(app));
        }
        auto* app = reinterpret_cast<MainWindow*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        return app ? app->OnMessage(message, wParam, lParam) : DefWindowProcW(window, message, wParam, lParam);
    }

    LRESULT OnMessage(UINT message, WPARAM wParam, LPARAM lParam) {
        switch (message) {
        case WM_CREATE:
            return Initialize() ? 0 : -1;
        case WM_SIZE:
            Layout();
            return 0;
        case WM_GETMINMAXINFO: {
            auto* info = reinterpret_cast<MINMAXINFO*>(lParam);
            const UINT dpi = GetDpiForWindow(window_);
            info->ptMinTrackSize.x = Scale(520, dpi);
            info->ptMinTrackSize.y = Scale(405, dpi);
            return 0;
        }
        case WM_DPICHANGED: {
            const auto& bounds = *reinterpret_cast<const RECT*>(lParam);
            SetFonts();
            SetWindowPos(window_, nullptr, bounds.left, bounds.top, bounds.right - bounds.left,
                         bounds.bottom - bounds.top, SWP_NOACTIVATE | SWP_NOZORDER);
            Layout();
            return 0;
        }
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED) {
                OnClick(LOWORD(wParam));
            }
            return 0;
        case WM_NOTIFY:
            return OnNotify(reinterpret_cast<NMHDR*>(lParam));
        case WM_DISPLAYCHANGE:
            QueueRefresh();
            return 0;
        case WM_DEVICECHANGE:
            if (wParam == DBT_DEVNODES_CHANGED) {
                QueueRefresh();
            }
            return TRUE;
        case WM_TIMER:
            if (wParam == kRefreshTimer) {
                KillTimer(window_, kRefreshTimer);
                Refresh();
            } else if (wParam == kIdentityTimer) {
                StopIdentify();
            }
            return 0;
        case kRequestUnlock:
            Unlock(reinterpret_cast<HWND>(lParam));
            return 0;
        case WM_CLOSE:
            if (!dialogOpen_ && (!overlay_->active() || Unlock())) {
                DestroyWindow(window_);
            }
            return 0;
        case WM_QUERYENDSESSION:
            return TRUE;
        case WM_ENDSESSION:
            if (wParam) {
                DestroyWindow(window_);
            }
            return 0;
        case WM_DESTROY:
            StopIdentify();
            KillTimer(window_, kRefreshTimer);
            if (overlay_) {
                overlay_->Release();
            }
            if (bodyFont_) {
                DeleteObject(bodyFont_);
            }
            if (titleFont_) {
                DeleteObject(titleFont_);
            }
            PostQuitMessage(0);
            return 0;
        default:
            return DefWindowProcW(window_, message, wParam, lParam);
        }
    }

    bool Initialize() {
        overlay_.emplace(WindowOverlayOps(instance_, window_, kRequestUnlock));
        title_ = AddControl(window_, WC_STATICW, kWindowTitle, SS_LEFT);
        count_ = AddControl(window_, WC_STATICW, L"", SS_LEFT, kCountId);
        identify_ = AddControl(window_, WC_BUTTONW, L"识别屏幕", WS_TABSTOP | BS_PUSHBUTTON, kIdentifyId);
        refresh_ = AddControl(window_, WC_BUTTONW, L"刷新屏幕", WS_TABSTOP | BS_PUSHBUTTON, kRefreshId);
        list_ = AddControl(window_, WC_LISTVIEWW, L"", WS_TABSTOP | LVS_REPORT | LVS_NOCOLUMNHEADER |
                          LVS_SINGLESEL | LVS_SHOWSELALWAYS, kListId, WS_EX_CLIENTEDGE);
        status_ = AddControl(window_, WC_STATICW, L"", SS_LEFT);
        setPassword_ = AddControl(window_, WC_BUTTONW, L"设置密码", WS_TABSTOP | BS_PUSHBUTTON, kSetPasswordId);
        apply_ = AddControl(window_, WC_BUTTONW, L"开始遮挡", WS_TABSTOP | BS_PUSHBUTTON, kApplyId);
        unlock_ = AddControl(window_, WC_BUTTONW, L"解除遮挡", WS_TABSTOP | BS_PUSHBUTTON, kUnlockId);
        if (!title_ || !count_ || !identify_ || !refresh_ || !list_ || !status_ || !setPassword_ || !apply_ || !unlock_) {
            return false;
        }
        ListView_SetExtendedListViewStyle(list_, LVS_EX_CHECKBOXES | LVS_EX_FULLROWSELECT | LVS_EX_DOUBLEBUFFER);
        LVCOLUMNW column{};
        column.mask = LVCF_WIDTH;
        column.cx = 100;
        if (ListView_InsertColumn(list_, 0, &column) == -1) {
            return false;
        }
        SetFonts();
        credentialStatus_ = passwords_.Load();
        Refresh();
        return true;
    }

    void SetFonts() {
        const UINT dpi = GetDpiForWindow(window_);
        const HFONT body = MakeFont(dpi, 15);
        const HFONT title = MakeFont(dpi, 26, FW_SEMIBOLD);
        if (body) {
            for (const HWND control : {count_, identify_, refresh_, list_, status_, setPassword_, apply_, unlock_}) {
                SetFont(control, body);
            }
            if (bodyFont_) {
                DeleteObject(bodyFont_);
            }
            bodyFont_ = body;
        }
        if (title) {
            SetFont(title_, title);
            if (titleFont_) {
                DeleteObject(titleFont_);
            }
            titleFont_ = title;
        }
    }

    void Layout() const {
        if (!list_) {
            return;
        }
        RECT client{};
        GetClientRect(window_, &client);
        const UINT dpi = GetDpiForWindow(window_);
        const int pad = Scale(22, dpi);
        const int right = client.right - pad;
        const int width = right - pad;
        const int buttonWidth = Scale(100, dpi);
        const int buttonHeight = Scale(32, dpi);
        const int gap = Scale(9, dpi);
        const int bottomY = client.bottom - pad - buttonHeight;
        const int statusY = bottomY - Scale(55, dpi);
        MoveWindow(title_, pad, Scale(20, dpi), width, Scale(36, dpi), TRUE);
        MoveWindow(count_, pad, Scale(68, dpi), width - 2 * (buttonWidth + gap), Scale(27, dpi), TRUE);
        MoveWindow(identify_, right - 2 * buttonWidth - gap, Scale(60, dpi), buttonWidth, buttonHeight, TRUE);
        MoveWindow(refresh_, right - buttonWidth, Scale(60, dpi), buttonWidth, buttonHeight, TRUE);
        MoveWindow(list_, pad, Scale(106, dpi), width, statusY - Scale(121, dpi), TRUE);
        RECT listClient{};
        GetClientRect(list_, &listClient);
        ListView_SetColumnWidth(list_, 0, listClient.right - Scale(2, dpi));
        MoveWindow(status_, pad, statusY, width, Scale(43, dpi), TRUE);
        MoveWindow(setPassword_, pad, bottomY, buttonWidth, buttonHeight, TRUE);
        MoveWindow(apply_, right - buttonWidth, bottomY, buttonWidth, buttonHeight, TRUE);
        MoveWindow(unlock_, right - buttonWidth, bottomY, buttonWidth, buttonHeight, TRUE);
    }

    void OnClick(int id) {
        switch (id) {
        case kIdentifyId:
            Identify();
            break;
        case kRefreshId:
            Refresh();
            break;
        case kSetPasswordId:
            if (!overlay_->active() && credentialStatus_ == CredentialStatus::Missing && SetPassword()) {
                Status(L"密码已设置。勾选屏幕后可以开始遮挡。");
            }
            break;
        case kApplyId:
            Apply();
            break;
        case kUnlockId:
            Unlock();
            break;
        }
    }

    LRESULT OnNotify(NMHDR* notification) {
        if (!notification || notification->hwndFrom != list_) {
            return 0;
        }
        if (notification->code == LVN_ITEMCHANGING) {
            const auto* item = reinterpret_cast<const NMLISTVIEW*>(notification);
            if (!updating_ && ((item->uOldState ^ item->uNewState) & LVIS_STATEIMAGEMASK)) {
                return overlay_->active() || !Selectable(item->iItem);
            }
        } else if (notification->code == LVN_ITEMCHANGED && !updating_) {
            UpdateControls();
        } else if (notification->code == NM_CUSTOMDRAW) {
            auto* draw = reinterpret_cast<NMLVCUSTOMDRAW*>(notification);
            if (draw->nmcd.dwDrawStage == CDDS_PREPAINT) {
                return CDRF_NOTIFYITEMDRAW;
            }
            if (draw->nmcd.dwDrawStage == CDDS_ITEMPREPAINT &&
                !Selectable(static_cast<int>(draw->nmcd.dwItemSpec))) {
                draw->clrText = GetSysColor(COLOR_GRAYTEXT);
                return CDRF_NEWFONT;
            }
        }
        return 0;
    }

    bool Selectable(int index) const {
        return topology_ && index >= 0 && static_cast<std::size_t>(index) < topology_->groups.size() &&
               topology_->groups[static_cast<std::size_t>(index)].selectable;
    }

    DeviceKeys SelectedKeys() const {
        DeviceKeys keys;
        if (topology_) {
            for (std::size_t index = 0; index < topology_->groups.size(); ++index) {
                const auto& group = topology_->groups[index];
                if (group.selectable && ListView_GetCheckState(list_, static_cast<int>(index))) {
                    keys.push_back(group.devicePaths);
                }
            }
        }
        return keys;
    }

    void SetTopology(std::optional<DisplayTopology> topology, const DeviceKeys& selected) {
        topology_ = std::move(topology);
        updating_ = true;
        SendMessageW(list_, WM_SETREDRAW, FALSE, 0);
        ListView_DeleteAllItems(list_);
        if (topology_) {
            const auto count = L"正在使用的显示器  " + std::to_wstring(topology_->activeCount) + L" 台";
            SetWindowTextW(count_, count.c_str());
            for (std::size_t at = 0; at < topology_->groups.size(); ++at) {
                const auto& group = topology_->groups[at];
                std::wstring label = L"屏幕 " + std::to_wstring(at + 1) + L"    ";
                for (std::size_t nameIndex = 0; nameIndex < group.names.size(); ++nameIndex) {
                    if (nameIndex) {
                        label += L" / ";
                    }
                    label += group.names[nameIndex];
                }
                if (group.primary) {
                    label += L"  （主屏幕）";
                }
                if (group.names.size() > 1 && group.selectable) {
                    label += L"  （共享画面）";
                }
                if (!group.selectable) {
                    label += L"  · 已检测到，暂不可遮挡";
                }
                LVITEMW item{};
                item.mask = LVIF_TEXT;
                item.iItem = static_cast<int>(at);
                item.pszText = label.data();
                const int row = ListView_InsertItem(list_, &item);
                if (row >= 0 && std::any_of(selected.begin(), selected.end(), [&](const auto& keys) {
                        return FindSelectableGroup(*topology_, keys) == &group;
                    })) {
                    ListView_SetCheckState(list_, row, TRUE);
                }
            }
        } else {
            SetWindowTextW(count_, L"暂时无法读取显示器");
        }
        SendMessageW(list_, WM_SETREDRAW, TRUE, 0);
        InvalidateRect(list_, nullptr, TRUE);
        updating_ = false;
        UpdateControls();
    }

    void UpdateControls() const {
        const bool active = overlay_->active();
        const bool selected = !SelectedKeys().empty();
        EnableWindow(identify_, !active && topology_ && !topology_->groups.empty());
        EnableWindow(setPassword_, !active && credentialStatus_ == CredentialStatus::Missing);
        EnableWindow(apply_, !active && selected && credentialStatus_ != CredentialStatus::Error);
        ShowWindow(apply_, active ? SW_HIDE : SW_SHOWNOACTIVATE);
        ShowWindow(unlock_, active ? SW_SHOWNOACTIVATE : SW_HIDE);
    }

    void Status(const wchar_t* text) const {
        SetWindowTextW(status_, text);
    }

    void ReportCurrentState() const {
        if (overlay_->active()) {
            Status(L"遮挡已开启。点击黑色区域，或点击「解除遮挡」。");
        } else if (credentialStatus_ == CredentialStatus::Error) {
            Status(L"读取本软件的密码记录失败，暂时无法开启遮挡。");
        } else if (credentialStatus_ == CredentialStatus::Missing) {
            Status(L"首次使用需设置密码。勾选屏幕，点击「开始遮挡」。");
        } else {
            Status(L"勾选要变成纯黑的屏幕，然后点击「开始遮挡」。");
        }
    }

    void QueueRefresh() {
        if (!SetTimer(window_, kRefreshTimer, 250, nullptr)) {
            Refresh();
        }
    }

    void Refresh() {
        StopIdentify();
        const DeviceKeys selected = SelectedKeys();
        auto topology = ReadDisplayTopology();
        bool allRetained = true;
        if (overlay_->active()) {
            if (topology) {
                allRetained = overlay_->Reconcile(*topology);
            } else {
                overlay_->Release();
                allRetained = false;
            }
        }
        if (activeDialog_) {
            SetWindowPos(activeDialog_, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
        }
        SetTopology(std::move(topology), selected);
        if (!allRetained) {
            Status(L"显示布局已变化，无法确认的屏幕已停止遮挡。请刷新后重新选择。");
        } else if (!topology_) {
            Status(L"无法读取当前显示布局，请点击「刷新屏幕」重试。");
        } else {
            ReportCurrentState();
        }
    }

    bool Prompt(bool setting, HWND anchor = nullptr) {
        if (dialogOpen_) {
            return false;
        }
        dialogOpen_ = true;
        PasswordDialog dialog(passwords_, setting, activeDialog_);
        const INT_PTR result = dialog.Show(instance_, window_, anchor);
        dialogOpen_ = false;
        if (result == -1) {
            Status(L"无法打开密码窗口，请重试。");
        }
        return result == IDOK;
    }

    bool SetPassword() {
        if (!Prompt(true)) {
            return false;
        }
        credentialStatus_ = CredentialStatus::Ready;
        UpdateControls();
        return true;
    }

    void Apply() {
        const DeviceKeys keys = SelectedKeys();
        if (overlay_->active() || keys.empty() || credentialStatus_ == CredentialStatus::Error || dialogOpen_) {
            return;
        }
        if (credentialStatus_ == CredentialStatus::Missing && !SetPassword()) {
            return;
        }

        StopIdentify();
        auto topology = ReadDisplayTopology();
        if (!topology) {
            SetTopology(std::nullopt, keys);
            Status(L"无法确认当前显示布局，请刷新后重新选择。");
            return;
        }
        std::vector<DisplayGroup> groups;
        for (const auto& selected : keys) {
            const auto* match = FindSelectableGroup(*topology, selected);
            if (match) {
                groups.push_back(*match);
            }
        }
        SetTopology(std::move(topology), keys);
        if (groups.size() != keys.size()) {
            Status(L"显示布局已变化。请确认屏幕选项，再开始遮挡。");
            return;
        }
        if (!overlay_->Apply(groups)) {
            Status(L"无法开启遮挡，请检查当前显示布局并重试。");
            return;
        }
        UpdateControls();
        ReportCurrentState();
    }

    bool Unlock(HWND anchor = nullptr) {
        if (!overlay_->active() || !Prompt(false, anchor)) {
            return false;
        }
        const bool released = overlay_->Release();
        UpdateControls();
        if (released) {
            Status(L"遮挡已解除。可以重新选择屏幕。");
        } else {
            Status(L"遮挡已解除，但 Windows 未确认释放保持唤醒请求。关闭窗口可结束程序。");
        }
        return true;
    }

    void Identify() {
        if (overlay_->active() || !topology_) {
            return;
        }
        StopIdentify();
        for (std::size_t index = 0; index < topology_->groups.size(); ++index) {
            const RECT bounds = topology_->groups[index].bounds;
            const LONG paneWidth = bounds.right - bounds.left;
            const LONG paneHeight = bounds.bottom - bounds.top;
            if (paneWidth <= 0 || paneHeight <= 0) {
                continue;
            }
            const LONG width = (std::min)(paneWidth, 128L);
            const LONG height = (std::min)(paneHeight, 80L);
            const int x = bounds.left + (paneWidth - width) / 2;
            const int y = bounds.top + (paneHeight - height) / 2;
            const HWND identity = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE,
                                                   kIdentityClassName, L"", WS_POPUP,
                                                   x, y, width, height, nullptr, nullptr, instance_,
                                                   reinterpret_cast<void*>(index + 1));
            if (identity) {
                identityWindows_.push_back(identity);
                ShowWindow(identity, SW_SHOWNOACTIVATE);
            }
        }
        if (!identityWindows_.empty() && !SetTimer(window_, kIdentityTimer, 2500, nullptr)) {
            StopIdentify();
        }
    }

    void StopIdentify() {
        KillTimer(window_, kIdentityTimer);
        for (const HWND identity : identityWindows_) {
            DestroyWindow(identity);
        }
        identityWindows_.clear();
    }

    HINSTANCE instance_;
    HWND window_ = nullptr;
    HWND title_ = nullptr;
    HWND count_ = nullptr;
    HWND identify_ = nullptr;
    HWND refresh_ = nullptr;
    HWND list_ = nullptr;
    HWND status_ = nullptr;
    HWND setPassword_ = nullptr;
    HWND apply_ = nullptr;
    HWND unlock_ = nullptr;
    HWND activeDialog_ = nullptr;
    HFONT titleFont_ = nullptr;
    HFONT bodyFont_ = nullptr;
    PasswordStore passwords_;
    CredentialStatus credentialStatus_ = CredentialStatus::Missing;
    std::optional<DisplayTopology> topology_;
    std::optional<OverlayController> overlay_;
    std::vector<HWND> identityWindows_;
    bool updating_ = false;
    bool dialogOpen_ = false;
};

}  // namespace

int RunScreenCover(HINSTANCE instance, int show, CredentialIo io) {
    const HANDLE singleInstance = CreateMutexW(nullptr, FALSE, L"Local\\ControlEverything.ScreenCover");
    if (!singleInstance) {
        return 1;
    }
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(singleInstance);
        return 0;
    }

    const INITCOMMONCONTROLSEX controls{sizeof(INITCOMMONCONTROLSEX), ICC_LISTVIEW_CLASSES};
    MainWindow app(instance, std::move(io));
    if (!InitCommonControlsEx(&controls) || !RegisterOverlayClass(instance) || !RegisterIdentityClass(instance) ||
        !app.Create(show)) {
        CloseHandle(singleInstance);
        return 1;
    }

    MSG message{};
    BOOL received = 0;
    while ((received = GetMessageW(&message, nullptr, 0, 0)) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    CloseHandle(singleInstance);
    return received == -1 ? 1 : static_cast<int>(message.wParam);
}

}  // namespace screen_cover

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int show) {
    return screen_cover::RunScreenCover(instance, show, screen_cover::UserCredentialIo());
}
