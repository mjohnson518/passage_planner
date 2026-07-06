"use client";

import { useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { Badge } from "../../components/ui/badge";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../components/ui/tabs";

const ExportDialog = dynamic(
  () =>
    import("../../components/export/ExportDialog").then((m) => ({
      default: m.ExportDialog,
    })),
  { ssr: false },
);
import {
  MapPin,
  Navigation,
  Download,
  Share2,
  AlertTriangle,
} from "lucide-react";
import type { Passage } from "@/types/shared";
import { logger } from "../../lib/logger";
import { authedFetch } from "../../lib/apiClient";
import { RouteTab } from "./_components/RouteTab";
import { WeatherTab } from "./_components/WeatherTab";
import { TidesTab } from "./_components/TidesTab";

export default function PassageDetailPage() {
  const params = useParams();
  const router = useRouter();
  const [showExportDialog, setShowExportDialog] = useState(false);

  const {
    data: passage = null,
    isLoading: loading,
    isError,
    refetch,
  } = useQuery<Passage>({
    queryKey: ["passage-detail", params.id],
    retry: false,
    queryFn: async () => {
      // Owner-scoped fetch through the authed proxy (Bearer + cookie). On any
      // failure we surface an explicit error — NEVER fabricated route/tide/
      // safety data on a navigation page.
      const response = await authedFetch(`/api/passages/${params.id}`);

      if (!response.ok) {
        logger.error("Failed to fetch passage detail", {
          status: response.status,
          passageId: String(params.id),
        });
        throw new Error(`Failed to fetch passage (${response.status})`);
      }

      return (await response.json()) as Passage;
    },
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <Navigation className="h-12 w-12 text-muted-foreground mx-auto mb-4 animate-pulse" />
          <p className="text-muted-foreground">Loading passage…</p>
        </div>
      </div>
    );
  }

  if (isError || !passage) {
    return (
      <div className="container mx-auto px-4 py-16 max-w-lg">
        <Card className="border-destructive/40">
          <CardContent className="p-8 text-center space-y-4">
            <AlertTriangle className="h-10 w-10 text-destructive mx-auto" />
            <div>
              <h1 className="text-xl font-semibold mb-1">
                Couldn&apos;t load this passage
              </h1>
              <p className="text-sm text-muted-foreground">
                We couldn&apos;t retrieve this passage. It may have been deleted,
                or you may not have access to it. No passage data is shown rather
                than risk displaying incorrect route, tide, or safety
                information.
              </p>
            </div>
            <div className="flex gap-2 justify-center">
              <Button variant="outline" onClick={() => refetch()}>
                Try again
              </Button>
              <Button onClick={() => router.push("/passages")}>
                Back to passages
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="container mx-auto px-4 py-6 max-w-6xl">
      {/* Header */}
      <div className="mb-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="font-display text-3xl md:text-4xl font-bold tracking-tight">
              {passage.name}
            </h1>
            <div className="flex items-center gap-2 mt-2 text-muted-foreground">
              <MapPin className="h-4 w-4" />
              <span>
                {passage.departure.name} → {passage.destination.name}
              </span>
              <Badge
                variant={
                  passage.status === "completed" ? "secondary" : "default"
                }
              >
                {passage.status}
              </Badge>
            </div>
          </div>

          <div className="flex gap-2">
            <Button variant="outline" size="sm">
              <Share2 className="h-4 w-4 mr-2" />
              Share
            </Button>
            <Button size="sm" onClick={() => setShowExportDialog(true)}>
              <Download className="h-4 w-4 mr-2" />
              Export
            </Button>
          </div>
        </div>
      </div>

      {/* Key Metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Distance
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{passage.distance} nm</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Duration
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {passage.estimatedDuration}h
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Departure
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-lg font-medium">
              {new Date(passage.departureTime).toLocaleDateString()}
            </div>
            <p className="text-xs text-muted-foreground">
              {new Date(passage.departureTime).toLocaleTimeString()}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Waypoints
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {passage.waypoints.length + 2}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Detailed Information */}
      <Tabs defaultValue="route" className="space-y-4">
        <TabsList className="grid w-full grid-cols-4">
          <TabsTrigger value="route">Route</TabsTrigger>
          <TabsTrigger value="weather">Weather</TabsTrigger>
          <TabsTrigger value="tides">Tides</TabsTrigger>
          <TabsTrigger value="safety">Safety</TabsTrigger>
        </TabsList>

        <TabsContent value="route" className="space-y-4">
          <RouteTab passage={passage} />
        </TabsContent>

        <TabsContent value="weather">
          <WeatherTab passage={passage} />
        </TabsContent>

        <TabsContent value="tides">
          <TidesTab passage={passage} />
        </TabsContent>

        <TabsContent value="safety">
          <Card>
            <CardHeader>
              <CardTitle>Safety Information</CardTitle>
              <CardDescription>
                Emergency contacts and navigation warnings
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                <div>
                  <h4 className="font-medium mb-2">VHF Channels</h4>
                  <div className="flex gap-2">
                    {passage.safety.vhfChannels.map((channel: any) => (
                      <Badge key={channel} variant="outline">
                        CH {channel}
                      </Badge>
                    ))}
                  </div>
                </div>

                {passage.safety.navigationWarnings.length > 0 && (
                  <div>
                    <h4 className="font-medium mb-2">Navigation Warnings</h4>
                    <div className="space-y-2">
                      {passage.safety.navigationWarnings.map((warning: any) => (
                        <div key={warning} className="flex items-start gap-2">
                          <AlertTriangle className="h-4 w-4 text-warning mt-0.5" />
                          <p className="text-sm">{warning}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Export Dialog */}
      {passage && (
        <ExportDialog
          open={showExportDialog}
          onOpenChange={setShowExportDialog}
          passage={passage}
        />
      )}
    </div>
  );
}
