"use client";

// Force dynamic rendering to avoid SSR issues with browser APIs
export const dynamic = "force-dynamic";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "../../contexts/AuthContext";
import { AgentHealthDashboard } from "../../components/monitoring/AgentHealthDashboard";
import { Header } from "../../components/layout/Header";
import { Shield } from "lucide-react";

export default function AgentMonitoringPage() {
  const { user } = useAuth();
  const { push } = useRouter();
  const [isAdmin, setIsAdmin] = useState(false);

  useEffect(() => {
    if (!user) {
      push("/login");
      return;
    }

    // Authorization is verified SERVER-SIDE (never via a client-side email
    // list, which ships in the bundle and is trivially bypassed). The
    // orchestrator's /api/admin/verify enforces the real role check.
    let cancelled = false;
    fetch("/api/admin/verify", { credentials: "include" })
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setIsAdmin(true);
        } else {
          push("/dashboard");
        }
      })
      .catch(() => {
        if (!cancelled) push("/dashboard");
      });

    return () => {
      cancelled = true;
    };
  }, [user, push]);

  if (!isAdmin) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <Shield className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
          <p className="text-muted-foreground">Checking access…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="container mx-auto px-4 py-8">
        <AgentHealthDashboard />
      </main>
    </div>
  );
}
