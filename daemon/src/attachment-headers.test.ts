import { expect, test } from "bun:test"
import { attachmentResponseHeaders } from "./server"
import { thumbResponse } from "./watch/thumbs"

test("attachmentResponseHeaders sets nosniff and sandbox, and forces attachment for non-raster types", () => {
  expect(attachmentResponseHeaders("image/png", 12)).toEqual({
    "content-type": "image/png",
    "content-length": "12",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
  })
  expect(attachmentResponseHeaders("image/svg+xml; charset=utf-8", 20)).toEqual({
    "content-type": "image/svg+xml; charset=utf-8",
    "content-length": "20",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
    "content-disposition": "attachment",
  })
  expect(attachmentResponseHeaders("text/html", 30)).toEqual({
    "content-type": "text/html",
    "content-length": "30",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
    "content-disposition": "attachment",
  })
})

test("thumbResponse sets X-Content-Type-Options: nosniff", () => {
  const res = thumbResponse({ data: new Uint8Array([1, 2, 3]), width: 100, height: 100, cropped: false })
  expect(res.headers.get("x-content-type-options")).toBe("nosniff")
})
