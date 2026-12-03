import io
import os

import cv2
import numpy as np
import pytesseract
import pypdfium2 as pdfium
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from PIL import Image

app = FastAPI(title="Invoice OCR")

MAX_PAGES = int(os.environ.get("OCR_MAX_PAGES", "5"))
TESSERACT_CONFIG = "--oem 3 --psm 6 -c preserve_interword_spaces=1"


def render_pages(body: bytes, content_type: str) -> list[Image.Image]:
    if body[:4] == b"%PDF":
        document = pdfium.PdfDocument(body)
        pages = []
        for index, page in enumerate(document):
            if index >= MAX_PAGES:
                break
            pages.append(page.render(scale=300 / 72).to_pil())
        return pages
    return [Image.open(io.BytesIO(body))]


def preprocess(image: Image.Image) -> Image.Image:
    image = image.convert("L")
    width, height = image.size
    if width < 2000:
        scale = 2000 / width
        image = image.resize((int(width * scale), int(height * scale)), Image.Resampling.LANCZOS)
    array = np.array(image)
    array = cv2.fastNlMeansDenoising(array, None, 10, 7, 21)
    _, array = cv2.threshold(array, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    return Image.fromarray(array)


def mean_confidence(image: Image.Image) -> float | None:
    try:
        data = pytesseract.image_to_data(
            image, config="--oem 3 --psm 6", output_type=pytesseract.Output.DICT
        )
    except Exception:
        return None
    values = []
    for value in data.get("conf", []):
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if number >= 0:
            values.append(number)
    return round(sum(values) / len(values) / 100, 4) if values else None


@app.get("/health")
def health():
    return {
        "ok": True,
        "engine": "tesseract",
        "version": str(pytesseract.get_tesseract_version()),
        "max_pages": MAX_PAGES,
    }


@app.post("/ocr")
async def ocr(request: Request):
    body = await request.body()
    if not body:
        return JSONResponse({"error": "empty_body"}, status_code=400)
    content_type = request.headers.get("content-type", "")
    try:
        images = render_pages(body, content_type)
    except Exception as exc:  # noqa: BLE001 - return a useful decode error
        return JSONResponse({"error": "decode_failed", "detail": str(exc)}, status_code=422)

    texts: list[str] = []
    confidences: list[float] = []
    for image in images:
        prepared = preprocess(image)
        text = pytesseract.image_to_string(prepared, config=TESSERACT_CONFIG).strip()
        if text:
            texts.append(text)
            confidence = mean_confidence(prepared)
            if confidence is not None:
                confidences.append(confidence)

    text = "\n\n".join(texts)
    return {
        "text": text,
        "pages": len(images),
        "confidence": round(sum(confidences) / len(confidences), 4) if confidences else None,
        "engine": "tesseract",
    }
