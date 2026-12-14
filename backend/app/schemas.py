import re

from pydantic import BaseModel, EmailStr, Field, field_validator

SAFE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,36}$")


def _clean_non_empty_text(value: str, *, field_name: str, min_len: int, max_len: int) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field_name} must not be empty or whitespace")
    if any(ord(char) < 32 or ord(char) == 127 for char in cleaned):
        raise ValueError(f"{field_name} contains invalid control characters")
    if len(cleaned) < min_len or len(cleaned) > max_len:
        raise ValueError(f"{field_name} must be between {min_len} and {max_len} characters")
    return cleaned


def _validate_optional_id(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if not SAFE_ID_PATTERN.match(cleaned):
        raise ValueError("Invalid identifier format")
    return cleaned


class RegisterRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12, max_length=128)
    display_name: str = Field(min_length=1, max_length=80)
    invite_token: str | None = Field(default=None, max_length=256)

    @field_validator("display_name")
    @classmethod
    def validate_display_name(cls, value: str) -> str:
        return _clean_non_empty_text(value, field_name="Display name", min_len=1, max_len=80)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)
    device_id: str | None = Field(default=None, max_length=36)
    remember_me: bool = False
    device_name: str | None = Field(default=None, max_length=100)
    platform: str | None = Field(default=None, max_length=64)

    @field_validator("device_id")
    @classmethod
    def validate_device_id(cls, value: str | None) -> str | None:
        return _validate_optional_id(value)

    @field_validator("device_name")
    @classmethod
    def validate_device_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _clean_non_empty_text(value, field_name="Device name", min_len=1, max_len=100)

    @field_validator("platform")
    @classmethod
    def validate_platform(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _clean_non_empty_text(value, field_name="Platform", min_len=1, max_len=64)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int


class DeviceRequest(BaseModel):
    label: str = Field(min_length=1, max_length=100)
    identity_key: str = Field(min_length=16, max_length=256)
    signed_prekey: str = Field(min_length=16, max_length=512)
    challenge_id: str = Field(min_length=8, max_length=128)
    signature: str = Field(min_length=16, max_length=512)

    @field_validator("label")
    @classmethod
    def validate_label(cls, value: str) -> str:
        return _clean_non_empty_text(value, field_name="Device label", min_len=1, max_len=100)


class StartConversationRequest(BaseModel):
    email: EmailStr


class EnvelopeRequest(BaseModel):
    conversation_id: str = Field(min_length=1, max_length=36)
    client_message_id: str = Field(min_length=1, max_length=36)
    ciphertext: str = Field(min_length=16, max_length=2_000_000)

    @field_validator("conversation_id", "client_message_id")
    @classmethod
    def validate_ids(cls, value: str) -> str:
        cleaned = value.strip()
        if not SAFE_ID_PATTERN.match(cleaned):
            raise ValueError("Invalid identifier format")
        return cleaned
