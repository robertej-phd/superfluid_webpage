from typing import Literal

from pydantic import EmailStr, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    app_env: Literal["production", "development"] = "production"
    quote_mode: Literal["proxy"] | None = None
    resend_api_key: SecretStr | None = None
    mail_from: EmailStr | None = None
    mail_to: EmailStr | None = None
    enable_llms: bool = True
    enable_agents: bool = True
    enable_mcp: bool = True

    @property
    def development(self) -> bool:
        return self.app_env == "development"

    def features(self, hostname: str | None) -> set[str]:
        host = (hostname or "").lower().rstrip(".")
        if host not in {"hyperfluid.systems", "www.hyperfluid.systems"} and not (
            self.development and host == "hyperfluid.localhost"
        ):
            return set()
        flags = {"llms": self.enable_llms, "agents": self.enable_agents}
        return {name for name, enabled in flags.items() if enabled}
