"use client";

import { Dispatch, SetStateAction } from "react";
import {
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { Label } from "../../components/ui/label";
import { TabsContent } from "../../components/ui/tabs";
import { MapPin, Plus, X, ChevronUp, ChevronDown } from "lucide-react";
import PortSelector from "../../components/location/PortSelector";
import type { PlannerFormData, Waypoint } from "./planner-form-types";

interface RouteTabPanelProps {
  formData: PlannerFormData;
  setFormData: Dispatch<SetStateAction<PlannerFormData>>;
  onAddWaypoint: () => void;
  onRemoveWaypoint: (id: string) => void;
  onUpdateWaypoint: (id: string, patch: Partial<Omit<Waypoint, "id">>) => void;
  onMoveWaypoint: (id: string, direction: "up" | "down") => void;
}

export function RouteTabPanel({
  formData,
  setFormData,
  onAddWaypoint,
  onRemoveWaypoint,
  onUpdateWaypoint,
  onMoveWaypoint,
}: RouteTabPanelProps) {
  return (
    <TabsContent value="route" className="mt-0">
      <CardHeader className="pb-4">
        <CardTitle className="text-lg">Route Planning</CardTitle>
        <CardDescription>
          Define your departure, destination, and any waypoints
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <Label htmlFor="departure">Departure Port *</Label>
            <div className="relative mt-1">
              <MapPin className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none z-10" />
              <PortSelector
                data-testid="planner-departure"
                value={formData.departure}
                onChange={(value) =>
                  setFormData((prev) => ({ ...prev, departure: value }))
                }
                onPortSelected={(port) => {
                  setFormData((prev) => ({
                    ...prev,
                    departure: port.name,
                    departureCoords: {
                      latitude: port.lat,
                      longitude: port.lng,
                    },
                  }));
                }}
                placeholder="Type port name (e.g., Miami, Gibraltar, Singapore)"
                className="pl-10"
                id="departure"
              />
            </div>
          </div>

          <div>
            <Label htmlFor="destination">Destination Port *</Label>
            <div className="relative mt-1">
              <MapPin className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none z-10" />
              <PortSelector
                data-testid="planner-destination"
                value={formData.destination}
                onChange={(value) =>
                  setFormData((prev) => ({ ...prev, destination: value }))
                }
                onPortSelected={(port) => {
                  setFormData((prev) => ({
                    ...prev,
                    destination: port.name,
                    destinationCoords: {
                      latitude: port.lat,
                      longitude: port.lng,
                    },
                  }));
                }}
                placeholder="Type port name (e.g., Charleston, Athens, Hong Kong)"
                className="pl-10"
                id="destination"
              />
            </div>
          </div>
        </div>

        {/* Waypoints */}
        <div>
          <div className="flex justify-between items-center mb-2">
            <Label>Waypoints (Optional)</Label>
            <Button
              type="button"
              data-testid="planner-add-waypoint"
              variant="outline"
              size="sm"
              onClick={onAddWaypoint}
              className="h-8"
            >
              <Plus className="h-3 w-3 mr-1" />
              Add
            </Button>
          </div>

          {formData.waypoints.length > 0 ? (
            <div className="space-y-2">
              {formData.waypoints.map((waypoint, index) => {
                const hasCoords =
                  Number.isFinite(waypoint.latitude) &&
                  Number.isFinite(waypoint.longitude);
                return (
                  <div
                    key={waypoint.id}
                    data-testid={`planner-waypoint-${index}`}
                    className="flex gap-2 items-start"
                  >
                    <div className="flex-1">
                      <PortSelector
                        data-testid={`planner-waypoint-${index}-selector`}
                        id={`waypoint-${waypoint.id}`}
                        value={waypoint.name}
                        // Typing invalidates any previously selected
                        // coordinates — a row must never silently keep
                        // pointing at a place whose label was edited away.
                        onChange={(value) =>
                          onUpdateWaypoint(waypoint.id, {
                            name: value,
                            latitude: undefined,
                            longitude: undefined,
                          })
                        }
                        onPortSelected={(port) =>
                          onUpdateWaypoint(waypoint.id, {
                            name: port.name,
                            latitude: port.lat,
                            longitude: port.lng,
                          })
                        }
                        placeholder={`Waypoint ${index + 1} — type a port or place name`}
                      />
                      {hasCoords ? (
                        <p
                          data-testid={`planner-waypoint-${index}-coords`}
                          className="mt-1 text-xs text-muted-foreground tabular-nums"
                        >
                          {waypoint.latitude!.toFixed(4)},{" "}
                          {waypoint.longitude!.toFixed(4)}
                        </p>
                      ) : (
                        <p
                          data-testid={`planner-waypoint-${index}-no-coords`}
                          className="mt-1 text-xs text-warning"
                        >
                          No location set — pick from the dropdown
                        </p>
                      )}
                    </div>
                    <Button
                      type="button"
                      data-testid={`planner-waypoint-${index}-up`}
                      variant="ghost"
                      size="icon"
                      aria-label={`Move waypoint ${index + 1} up`}
                      disabled={index === 0}
                      onClick={() => onMoveWaypoint(waypoint.id, "up")}
                      className="h-10 w-8"
                    >
                      <ChevronUp className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      data-testid={`planner-waypoint-${index}-down`}
                      variant="ghost"
                      size="icon"
                      aria-label={`Move waypoint ${index + 1} down`}
                      disabled={index === formData.waypoints.length - 1}
                      onClick={() => onMoveWaypoint(waypoint.id, "down")}
                      className="h-10 w-8"
                    >
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      data-testid={`planner-waypoint-${index}-remove`}
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove waypoint ${index + 1}`}
                      onClick={() => onRemoveWaypoint(waypoint.id)}
                      className="h-10 w-10"
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No waypoints added. Add waypoints to route via specific places —
              the route between them still avoids land automatically.
            </p>
          )}
        </div>
      </CardContent>
    </TabsContent>
  );
}
