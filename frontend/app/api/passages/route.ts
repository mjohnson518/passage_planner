export const runtime = "edge";

import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { serverLogger } from "../../lib/server-logger";

export async function GET(request: Request) {
  try {
    const headersList = await headers();
    const authorization = headersList.get("authorization");
    const cookie = headersList.get("cookie");

    // Post-cookie-migration callers authenticate via the auth_token httpOnly
    // cookie OR a Bearer token. Require at least one; forward both so the
    // orchestrator can verify whichever is present.
    if (!authorization && !cookie) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Forward to orchestrator
    const response = await fetch(
      `${process.env.ORCHESTRATOR_URL || "http://localhost:8080"}/api/passages`,
      {
        cache: "no-store",
        headers: {
          ...(authorization && { Authorization: authorization }),
          ...(cookie && { Cookie: cookie }),
        },
      },
    );

    if (!response.ok) {
      const error = await response.text();
      return NextResponse.json({ error }, { status: response.status });
    }

    const passages = await response.json();
    return NextResponse.json(passages);
  } catch (error) {
    serverLogger.error("Failed to fetch passages", { error: String(error) });
    return NextResponse.json(
      { error: "Failed to fetch passages" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const headersList = await headers();
    const authorization = headersList.get("authorization");
    const cookie = headersList.get("cookie");

    if (!authorization && !cookie) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Forward to orchestrator
    const response = await fetch(
      `${process.env.ORCHESTRATOR_URL || "http://localhost:8080"}/api/passages`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          ...(authorization && { Authorization: authorization }),
          ...(cookie && { Cookie: cookie }),
        },
        body: JSON.stringify(body),
      },
    );

    if (!response.ok) {
      const error = await response.text();
      return NextResponse.json({ error }, { status: response.status });
    }

    const passage = await response.json();
    return NextResponse.json(passage);
  } catch (error) {
    serverLogger.error("Failed to create passage", { error: String(error) });
    return NextResponse.json(
      { error: "Failed to create passage" },
      { status: 500 },
    );
  }
}
