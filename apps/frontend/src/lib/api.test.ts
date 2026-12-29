/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AxiosError, AxiosHeaders } from "axios";
import { API_BASE_URL, getApiErrorMessage, resolveApiBaseUrl } from "./api";
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL,
  resolveSupabaseConfig,
  sanitizeEnvValue,
} from "./env";

describe("resolveApiBaseUrl", () => {
  it("defaults to /api when VITE_API_URL is unset, empty, quoted-empty, or root slash", () => {
    assert.equal(resolveApiBaseUrl(undefined), "/api");
    assert.equal(resolveApiBaseUrl(null), "/api");
    assert.equal(resolveApiBaseUrl(""), "/api");
    assert.equal(resolveApiBaseUrl("   "), "/api");
    assert.equal(resolveApiBaseUrl('""'), "/api");
    assert.equal(resolveApiBaseUrl("'   '"), "/api");
    assert.equal(resolveApiBaseUrl("/"), "/api");
    assert.equal(resolveApiBaseUrl('"/api/"'), "/api");
    assert.equal(API_BASE_URL, "/api");
  });

  it("strips surrounding quotes and trailing slashes from VITE_API_URL", () => {
    assert.equal(
      resolveApiBaseUrl(' "http://localhost:3000/" ', "localhost"),
      "http://localhost:3000",
    );
    assert.equal(
      resolveApiBaseUrl("'https://api.mody.example.com/v1///'", "mody-kkrissshnaa.vercel.app"),
      "https://api.mody.example.com/v1",
    );
  });

  it("ignores localhost and loopback VITE_API_URL values on non-localhost deployed origins", () => {
    const deployedOrigins = [
      "mody-kkrissshnaa.vercel.app",
      "mody-git-preview.vercel.app",
      "localhost.example.com",
      "example.com",
    ];

    const localApiUrls = [
      "http://localhost:3000",
      '"http://localhost:3000/"',
      "'https://localhost:8443/api/'",
      "http://127.0.0.1:3000",
      "http://127.0.0.2:3000",
      "http://[::1]:3000",
      "http://0.0.0.0:3000",
      "http://backend.localhost:3000",
      "//localhost:3000",
      "localhost:3000",
    ];

    for (const origin of deployedOrigins) {
      for (const apiUrl of localApiUrls) {
        assert.equal(
          resolveApiBaseUrl(apiUrl, origin),
          "/api",
          `Expected ${apiUrl} on ${origin} to fall back to /api`,
        );
      }
    }
  });

  it("reads window.location.hostname when browserHostname is omitted", () => {
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        location: {
          hostname: "mody-kkrissshnaa.vercel.app",
        },
      },
    });

    try {
      assert.equal(
        resolveApiBaseUrl('"http://localhost:3000"'),
        "/api",
      );
      assert.equal(
        resolveApiBaseUrl("https://api.mody.example.com/"),
        "https://api.mody.example.com",
      );
    } finally {
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          configurable: true,
          writable: true,
          value: originalWindow,
        });
      }
    }
  });

  it("allows localhost VITE_API_URL on localhost, 127.0.0.1, [::1], and *.localhost dev origins and in SSR", () => {
    const devOrigins = [
      "localhost",
      "LOCALHOST",
      "127.0.0.1",
      "[::1]",
      "::1",
      "app.localhost",
    ];

    for (const origin of devOrigins) {
      assert.equal(
        resolveApiBaseUrl('"http://localhost:3000/"', origin),
        "http://localhost:3000",
      );
      assert.equal(
        resolveApiBaseUrl("http://127.0.0.1:3000", origin),
        "http://127.0.0.1:3000",
      );
    }

    assert.equal(
      resolveApiBaseUrl("http://localhost:3000"),
      "http://localhost:3000",
    );
    assert.equal(
      resolveApiBaseUrl("http://localhost:3000", null),
      "http://localhost:3000",
    );
  });

  it("allows custom HTTPS VITE_API_URL on deployed origins", () => {
    assert.equal(
      resolveApiBaseUrl("https://api.mody.example.com/", "mody-kkrissshnaa.vercel.app"),
      "https://api.mody.example.com",
    );
    assert.equal(
      resolveApiBaseUrl(
        '"https://localhost-proxy.example.com/api/"',
        "mody-kkrissshnaa.vercel.app",
      ),
      "https://localhost-proxy.example.com/api",
    );
  });
});

function makeAxiosError(params: {
  message: string;
  status?: number;
  data?: unknown;
}): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError(
    params.message,
    "ERR_BAD_RESPONSE",
    { headers },
    undefined,
    params.status !== undefined
      ? {
          data: params.data,
          status: params.status,
          statusText: "",
          headers,
          config: { headers },
        }
      : undefined,
  );
}

describe("getApiErrorMessage", () => {
  it("extracts JSON error and message fields", () => {
    assert.equal(
      getApiErrorMessage(
        makeAxiosError({
          message: "Request failed with status code 400",
          status: 400,
          data: { error: "Insufficient balance" },
        }),
      ),
      "Insufficient balance",
    );
    assert.equal(
      getApiErrorMessage(
        makeAxiosError({
          message: "Request failed with status code 503",
          status: 503,
          data: { message: "Database temporarily unavailable" },
        }),
      ),
      "Database temporarily unavailable",
    );
    assert.equal(
      getApiErrorMessage(
        makeAxiosError({
          message: "Request failed with status code 500",
          status: 500,
          data: '{"error":"Parsed JSON error"}',
        }),
      ),
      "Parsed JSON error",
    );
  });

  it("handles Vercel plain-text 500/503 errors and avoids leaking raw HTML", () => {
    assert.equal(
      getApiErrorMessage(
        makeAxiosError({
          message: "Request failed with status code 500",
          status: 500,
          data: "A server error has occurred\n\nFUNCTION_INVOCATION_FAILED\n\nbom1::abc123",
        }),
      ),
      "Backend service failed (HTTP 500: FUNCTION_INVOCATION_FAILED)",
    );

    assert.equal(
      getApiErrorMessage(
        makeAxiosError({
          message: "Request failed with status code 503",
          status: 503,
          data: "Service temporarily unavailable",
        }),
      ),
      "Service temporarily unavailable",
    );

    assert.equal(
      getApiErrorMessage(
        makeAxiosError({
          message: "Request failed with status code 502",
          status: 502,
          data: "<!doctype html><html><body><h1>502 Bad Gateway</h1></body></html>",
        }),
      ),
      "Server returned an error page (HTTP 502)",
    );

    const longPlainText = "x".repeat(300);
    const truncated = getApiErrorMessage(
      makeAxiosError({
        message: "Request failed with status code 500",
        status: 500,
        data: longPlainText,
      }),
    );
    assert.equal(truncated.length, 240);
    assert.ok(truncated.endsWith("..."));
  });

  it("preserves standard Error messages and fallback text", () => {
    assert.equal(
      getApiErrorMessage(new Error("No compatible Solana wallet found")),
      "No compatible Solana wallet found",
    );
    assert.equal(getApiErrorMessage(null), "Unexpected error occurred");
  });
});

describe("sanitizeEnvValue and resolveSupabaseConfig", () => {
  it("strips matching quotes and whitespace cleanly", () => {
    assert.equal(sanitizeEnvValue(' "hello" '), "hello");
    assert.equal(sanitizeEnvValue("'\"nested\"'"), "nested");
    assert.equal(sanitizeEnvValue('""'), "");
    assert.equal(sanitizeEnvValue(undefined), "");
  });

  it("sanitizes quoted Supabase env vars and safely falls back on empty or invalid values", () => {
    assert.deepEqual(resolveSupabaseConfig(undefined, undefined), {
      url: DEFAULT_SUPABASE_URL,
      publishableKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY,
    });

    assert.deepEqual(resolveSupabaseConfig('""', '""'), {
      url: DEFAULT_SUPABASE_URL,
      publishableKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY,
    });

    assert.deepEqual(
      resolveSupabaseConfig(
        ' "https://custom.supabase.co/" ',
        "'sb_publishable_custom_key'",
      ),
      {
        url: "https://custom.supabase.co",
        publishableKey: "sb_publishable_custom_key",
      },
    );

    assert.deepEqual(resolveSupabaseConfig("not-a-valid-url", "   "), {
      url: DEFAULT_SUPABASE_URL,
      publishableKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY,
    });
  });
});
