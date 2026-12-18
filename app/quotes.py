import asyncio
from dataclasses import dataclass
from decimal import Decimal
from os import SEEK_END
from secrets import token_hex
from typing import BinaryIO, Protocol

from fastapi import HTTPException, Request
from starlette.datastructures import UploadFile

MAX_MODEL = 10 * 1024 * 1024


@dataclass(frozen=True)
class Quote:
    reference: str
    total: Decimal
    currency: str


@dataclass(frozen=True)
class Pending:
    reference: str


class QuoteEngine(Protocol):
    materials: tuple[str, ...]

    async def submit(self, model: BinaryIO, material: str, quantity: int) -> Quote | Pending:
        """Consume the untrusted STL before returning; the stream is request-scoped."""
        ...


class ProxyEngine:
    """File-size demonstration only. The form owns and closes the spooled stream."""

    materials = ("PLA", "PETG")

    @staticmethod
    def estimate_cents(file_size_bytes: int, material: str, quantity: int) -> int:
        blocks = (file_size_bytes + 65535) // 65536
        base = {"PLA": 225, "PETG": 300}[material]
        return 475 + quantity * (base + 10 * blocks)

    async def submit(self, model: BinaryIO, material: str, quantity: int) -> Quote:
        total_cents = self.estimate_cents(model.seek(0, SEEK_END), material, quantity)
        return Quote(token_hex(12), Decimal(total_cents).scaleb(-2), "USD")


class PreviewEngine:
    materials = ("Sample material A", "Sample material B")

    async def submit(self, model: BinaryIO, material: str, quantity: int) -> Pending:
        return Pending("MOCK-ONLY")


async def process_upload(request: Request, engine: QuoteEngine) -> Quote | Pending:
    async with request.form(max_files=1, max_fields=2, max_part_size=1024) as form:
        model = form.get("model")
        material = form.get("material")
        quantity = form.get("quantity")
        if not isinstance(model, UploadFile) or not (model.filename or "").lower().endswith(".stl"):
            raise HTTPException(422, "Select an STL file.")
        if not model.size or model.size > MAX_MODEL:
            raise HTTPException(413, "Expected a nonempty file up to 10 MiB.")
        if not isinstance(material, str) or material not in engine.materials:
            raise HTTPException(422, "Choose an available material.")
        if not isinstance(quantity, str) or not quantity.isdecimal() or len(quantity) > 4 or int(quantity) < 1:
            raise HTTPException(422, "Use a quantity from 1 to 9999.")
        try:
            async with asyncio.timeout(15):
                return await engine.submit(model.file, material, int(quantity))
        except TimeoutError as exc:
            raise HTTPException(504, "Processing timed out.") from exc
