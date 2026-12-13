#include "password.h"

#include <windows.h>
#include <bcrypt.h>

#include <algorithm>
#include <utility>

namespace screen_cover {
namespace {

constexpr wchar_t CredentialKey[] = L"Software\\ControlEverything\\ScreenCover";
constexpr wchar_t CredentialValue[] = L"Credential";
constexpr std::uint8_t CredentialVersion = 1;
constexpr ULONG SaltSize = 16;
constexpr ULONG VerifierSize = 32;
constexpr ULONG RecordSize = 1 + SaltSize + VerifierSize;
constexpr std::size_t MaxPasswordCodeUnits = 128;
constexpr ULONGLONG Iterations = 600000;

template <typename Buffer>
struct ClearBuffer {
    Buffer& bytes;

    ~ClearBuffer() {
        if (!bytes.empty()) {
            SecureZeroMemory(bytes.data(), bytes.size() * sizeof(typename Buffer::value_type));
        }
    }
};

bool ValidPassword(const std::wstring& password) {
    return !password.empty() && password.size() <= MaxPasswordCodeUnits;
}

bool DeriveVerifier(const std::wstring& password, const std::uint8_t* salt, std::uint8_t* verifier) {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr,
                                    BCRYPT_ALG_HANDLE_HMAC_FLAG) < 0) {
        return false;
    }

    std::array<wchar_t, MaxPasswordCodeUnits> input{};
    const ClearBuffer<decltype(input)> clearInput{input};
    std::copy(password.begin(), password.end(), input.begin());
    const auto passwordBytes = static_cast<ULONG>(password.size() * sizeof(wchar_t));
    const NTSTATUS result = BCryptDeriveKeyPBKDF2(algorithm,
                                                  reinterpret_cast<PUCHAR>(input.data()),
                                                  passwordBytes, const_cast<PUCHAR>(salt), SaltSize,
                                                  Iterations, verifier, VerifierSize, 0);
    BCryptCloseAlgorithmProvider(algorithm, 0);
    return result >= 0;
}

bool EqualVerifier(const std::uint8_t* left, const std::uint8_t* right) {
    // Accumulate all bytes before testing equality, including an early mismatch.
    volatile std::uint8_t difference = 0;
    for (std::size_t index = 0; index < VerifierSize; ++index) {
        difference = static_cast<std::uint8_t>(difference | (left[index] ^ right[index]));
    }
    return difference == 0;
}

CredentialStatus ReadUserCredential(std::vector<std::uint8_t>& bytes) {
    bytes.resize(RecordSize);
    DWORD size = RecordSize;
    const LSTATUS result = RegGetValueW(HKEY_CURRENT_USER, CredentialKey, CredentialValue,
                                        RRF_RT_REG_BINARY | RRF_ZEROONFAILURE, nullptr,
                                        bytes.data(), &size);
    if (result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND) {
        return CredentialStatus::Missing;
    }
    if (result != ERROR_SUCCESS || size != RecordSize) {
        return CredentialStatus::Error;
    }
    return CredentialStatus::Ready;
}

bool WriteUserCredential(const std::vector<std::uint8_t>& bytes) {
    return RegSetKeyValueW(HKEY_CURRENT_USER, CredentialKey, CredentialValue, REG_BINARY,
                           bytes.data(), static_cast<DWORD>(bytes.size())) == ERROR_SUCCESS;
}

}  // namespace

CredentialIo UserCredentialIo() {
    return {ReadUserCredential, WriteUserCredential};
}

PasswordStore::PasswordStore(CredentialIo io) : io_(std::move(io)) {}

CredentialStatus PasswordStore::Load() {
    std::vector<std::uint8_t> bytes;
    const ClearBuffer<decltype(bytes)> clearBytes{bytes};
    const CredentialStatus status = io_.read(bytes);
    credential_.reset();

    if (status != CredentialStatus::Ready) {
        return status;
    }
    if (bytes.size() != RecordSize || bytes.front() != CredentialVersion) {
        return CredentialStatus::Error;
    }

    auto& credential = credential_.emplace();
    std::copy(bytes.begin() + 1, bytes.end(), credential.begin());
    return CredentialStatus::Ready;
}

bool PasswordStore::Set(const std::wstring& password) {
    if (!ValidPassword(password)) {
        return false;
    }

    std::vector<std::uint8_t> bytes(RecordSize);
    const ClearBuffer<decltype(bytes)> clearBytes{bytes};
    bytes.front() = CredentialVersion;
    std::uint8_t* const salt = bytes.data() + 1;
    if (BCryptGenRandom(nullptr, salt, SaltSize, BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0 ||
        !DeriveVerifier(password, salt, salt + SaltSize) || !io_.write(bytes)) {
        return false;
    }

    auto& credential = credential_.emplace();
    std::copy(bytes.begin() + 1, bytes.end(), credential.begin());
    return true;
}

bool PasswordStore::Verify(const std::wstring& password) const {
    if (!credential_ || !ValidPassword(password)) {
        return false;
    }

    std::array<std::uint8_t, VerifierSize> verifier{};
    const ClearBuffer<decltype(verifier)> clearVerifier{verifier};
    const std::uint8_t* const salt = credential_->data();
    return DeriveVerifier(password, salt, verifier.data()) &&
           EqualVerifier(verifier.data(), salt + SaltSize);
}

}  // namespace screen_cover
