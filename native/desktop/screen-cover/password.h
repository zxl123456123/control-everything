#pragma once

#include <array>
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <vector>

namespace screen_cover {

enum class CredentialStatus { Missing, Ready, Error };

struct CredentialIo {
    std::function<CredentialStatus(std::vector<std::uint8_t>&)> read;
    std::function<bool(const std::vector<std::uint8_t>&)> write;
};

CredentialIo UserCredentialIo();

class PasswordStore {
public:
    explicit PasswordStore(CredentialIo io);
    CredentialStatus Load();
    bool Set(const std::wstring& password);
    bool Verify(const std::wstring& password) const;

private:
    CredentialIo io_;
    std::optional<std::array<std::uint8_t, 48>> credential_;
};

}  // namespace screen_cover
