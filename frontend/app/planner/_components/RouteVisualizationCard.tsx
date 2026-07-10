"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { Compass } from "lucide-react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { SendFloatPlanButton } from "../../components/planner/SendFloatPlanButton";
import { SharePlanButton } from "../../components/planner/SharePlanButton";
import { ChartplotterExportMenu } from "../../components/planner/ChartplotterExportMenu";
import { authedFetch } from "../../lib/apiClient";
import { features } from "../../lib/features";
import type { PassageExport } from "../../types/shared";
import type { PassagePlanningResponse } from "../../../lib/services/passagePlanningService";

// Dynamic import for map component to avoid SSR issues
const RouteMap = dynamic(() => import("../../components/map/RouteMap"), {
  ssr: false,
  loading: () => (
    <div className="h-[400px] flex items-center justify-center">
      Loading map…
    </div>
  ),
});

interface RouteVisualizationCardProps {
  passagePlan: PassagePlanningResponse;
  departure: string;
  destination: string;
  boat: string;
  departureCoords: { latitude: number; longitude: number };
  destinationCoords: { latitude: number; longitude: number };
  savedPassageId: string | null;
  onSaved: (id: string) => void;
  /** ROUTE_INFEASIBLE gate — when true, hide save/float-plan/share/export
   *  actions entirely. A plan that is not navigable must never be saved,
   *  exported to a chartplotter, or sent as a float plan. */
  suppressActions?: boolean;
  /** Waypoint-table row click — pan the map to this waypoint and open its
   *  popup. `nonce` lets repeat clicks on the same row re-trigger. */
  focusWaypoint?: { index: number; nonce: number } | null;
}

export function RouteVisualizationCard({
  passagePlan,
  departure,
  destination,
  boat,
  departureCoords,
  destinationCoords,
  savedPassageId,
  onSaved,
  suppressActions = false,
  focusWaypoint = null,
}: RouteVisualizationCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Compass className="h-5 w-5" />
            Route Visualization
          </span>
          {suppressActions ? (
            <span
              className="text-xs font-medium text-destructive normal-case"
              data-testid="planner-actions-suppressed"
            >
              Save, export, and float-plan actions disabled — route is not
              navigable as planned.
            </span>
          ) : (
            <div className="flex gap-2 flex-wrap">
              <Button
                data-testid="planner-save-passage"
                size="sm"
                variant="default"
                onClick={async () => {
                  if (!passagePlan) return;
                  try {
                    // Route through authedFetch so the Supabase bearer token is
                    // attached (plus cookies) — POST /api/passages requires auth
                    // via verifyAuthAndGetUserId; a cookie-only request 401s.
                    const res = await authedFetch("/api/passages", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        name: `${departure} → ${destination}`,
                        plan: passagePlan,
                      }),
                    });
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const body = (await res.json().catch(() => ({}))) as {
                      passage?: { id?: string };
                    };
                    if (body.passage?.id) {
                      onSaved(body.passage.id);
                    }
                    toast.success("Passage saved to history");
                  } catch (err) {
                    toast.error(
                      "Could not save passage. Sign in to enable history.",
                    );
                  }
                }}
              >
                💾 Save
              </Button>
              <SendFloatPlanButton
                passageId={savedPassageId}
                departureLabel={departure}
                destinationLabel={destination}
              />
              <SharePlanButton passageId={savedPassageId} />
              {savedPassageId && (
                <Link href={`/passages/${savedPassageId}/logbook`}>
                  <Button
                    size="sm"
                    variant="outline"
                    title="Open passage logbook"
                  >
                    📖 Logbook
                  </Button>
                </Link>
              )}
              {features.exportPassage && (
                <>
                  {/* V4 — chartplotter-native exports. Replaces the single
                    GPX button; offers generic GPX (free) plus Premium
                    formats (RTZ for Raymarine/B&G/Simrad/Furuno,
                    Garmin-flavored GPX, OpenCPN GPX). */}
                  <ChartplotterExportMenu
                    filenameStem={`${departure}-${destination}`}
                    vesselName={boat || undefined}
                    buildPassage={() => ({
                      name: `${departure} to ${destination}`,
                      distance:
                        passagePlan?.route?.distanceNm ??
                        passagePlan?.route?.distance,
                      estimatedDuration:
                        passagePlan?.route?.estimatedDurationHours,
                      waypoints: (passagePlan?.route?.waypoints ?? []).map(
                        (w: any) => ({
                          name: w.name ?? "Waypoint",
                          latitude: w.latitude,
                          longitude: w.longitude,
                          coordinates: {
                            lat: w.latitude,
                            lng: w.longitude,
                          },
                        }),
                      ),
                      departure: {
                        name: departure,
                        latitude: departureCoords.latitude,
                        longitude: departureCoords.longitude,
                        coordinates: {
                          lat: departureCoords.latitude,
                          lng: departureCoords.longitude,
                        },
                      },
                      destination: {
                        name: destination,
                        latitude: destinationCoords.latitude,
                        longitude: destinationCoords.longitude,
                        coordinates: {
                          lat: destinationCoords.latitude,
                          lng: destinationCoords.longitude,
                        },
                      },
                    })}
                  />
                  <Button
                    data-testid="planner-export-pdf"
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      if (!passagePlan) return;
                      try {
                        const { downloadPassagePDF } = await import(
                          "../../lib/export/pdf"
                        );
                        const navWarnings = (
                          passagePlan.navigationWarnings?.warnings ?? []
                        ).map((w: any) => w.title ?? w.description ?? "");
                        await downloadPassagePDF({
                          name: `${departure} to ${destination}`,
                          distance:
                            passagePlan.route?.distanceNm ??
                            passagePlan.route?.distance,
                          estimatedDuration:
                            passagePlan.route?.estimatedDurationHours,
                          departure: {
                            name: departure,
                            coordinates: {
                              lat: departureCoords.latitude,
                              lng: departureCoords.longitude,
                            },
                          },
                          destination: {
                            name: destination,
                            coordinates: {
                              lat: destinationCoords.latitude,
                              lng: destinationCoords.longitude,
                            },
                          },
                          waypoints: (passagePlan.route?.waypoints ?? []).map(
                            (w: any) => ({
                              name: w.name ?? "Waypoint",
                              coordinates: {
                                lat: w.latitude,
                                lng: w.longitude,
                              },
                            }),
                          ),
                          vessel: boat ? { name: boat } : undefined,
                          safety: {
                            vhfChannels: [16],
                            navigationWarnings: navWarnings,
                            emergencyContacts: [],
                          },
                        } as unknown as PassageExport);
                        toast.success("PDF downloaded");
                      } catch (err) {
                        toast.error("PDF export failed. Please try again.");
                      }
                    }}
                  >
                    📄 PDF
                  </Button>
                </>
              )}
            </div>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {/* No `center` prop: RouteMap fits the UNWRAPPED route bounds itself.
            A naive departure/destination midpoint is wrong for routes that
            cross the antimeridian (e.g. Fiji→Tahiti averages to the wrong
            side of the world). */}
        <RouteMap
          waypoints={passagePlan.route.waypoints}
          zoom={6}
          height="400px"
          focusWaypoint={focusWaypoint}
        />
      </CardContent>
    </Card>
  );
}
