from pydantic import BaseModel, EmailStr, Field


class RegisterRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12, max_length=128)
    display_name: str = Field(min_length=1, max_length=80)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int


class DeviceRequest(BaseModel):
    label: str = Field(min_length=1, max_length=100)
    identity_key: str = Field(min_length=16, max_length=4096)
    signed_prekey: str = Field(min_length=16, max_length=4096)


class StartConversationRequest(BaseModel):
    email: EmailStr


class EnvelopeRequest(BaseModel):
    conversation_id: str
    client_message_id: str
    ciphertext: str = Field(min_length=16, max_length=2_000_000)
