import httpx
from pydantic import BaseModel, ConfigDict, EmailStr, Field

from .config import Settings


class Inquiry(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    name: str = Field(min_length=1, max_length=120, pattern=r"^[^\r\n]+$")
    email: EmailStr
    company: str = Field(default="", max_length=160, pattern=r"^[^\r\n]*$")
    description: str = Field(min_length=10, max_length=5000)
    website: str = Field(default="", max_length=0)


async def notify(settings: Settings, inquiry: Inquiry) -> bool:
    if settings.development:
        return True
    if not (settings.resend_api_key and settings.mail_from and settings.mail_to):
        return False
    try:
        async with httpx.AsyncClient(timeout=8) as client:
            response = await client.post(
                "https://api.resend.com/emails",
                headers={"Authorization": f"Bearer {settings.resend_api_key.get_secret_value()}"},
                json={
                    "from": settings.mail_from,
                    "to": [settings.mail_to],
                    "reply_to": inquiry.email,
                    "subject": "New project inquiry",
                    "text": (
                        f"Name: {inquiry.name}\nEmail: {inquiry.email}\n"
                        f"Organization: {inquiry.company}\n\n{inquiry.description}"
                    ),
                },
            )
            return response.is_success
    except httpx.HTTPError:
        return False
