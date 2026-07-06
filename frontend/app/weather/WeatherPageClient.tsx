"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../components/ui/button";
import {
  Cloud,
  Wind,
  Waves,
  Eye,
  Droplets,
  ThermometerSun,
  RefreshCw,
  Download,
  AlertTriangle,
} from "lucide-react";
import { useAuth } from "../contexts/AuthContext";
import { useAnalytics } from "../hooks/useAnalytics";
import { features } from "../lib/features";
import { MarineWarningsCard } from "./_components/MarineWarningsCard";
import type { MarineWarning } from "./_components/MarineWarningsCard";
import { WeatherControls } from "./_components/WeatherControls";
import { WeatherMap } from "./_components/WeatherMap";
import { WeatherSidebar } from "./_components/WeatherSidebar";
import type { Region, WeatherData, WeatherLayer } from "./_components/types";

// ============================================================================
// SAMPLE weather preview.
//
// This page has NO live marine-weather backend wired yet, so it renders a
// fixed set of illustrative values purely to demonstrate the map/sidebar UI.
// It MUST NOT fabricate random numbers (which read as live, changing data) or
// invent marine warnings — on a life-safety platform, false wind/wave readings
// and phantom gale/small-craft warnings are directly dangerous (both false
// reassurance and false alarm). Real, source-attributed forecasts live in the
// Passage Planner. A permanent "sample data — not for navigation" banner keeps
// this unmistakable to the user.
// ============================================================================
const SAMPLE_WEATHER: WeatherData = {
  windSpeed: 18,
  windDirection: 225,
  waveHeight: 2.4,
  wavePeriod: 8,
  precipitation: 1.2,
  temperature: 68,
  pressure: 1015,
  visibility: 9,
};

export default function WeatherPageClient() {
  const { user } = useAuth();
  const { track, trackFeature } = useAnalytics();
  const [selectedLayer, setSelectedLayer] = useState("wind");
  const [region, setRegion] = useState("northeast-atlantic");
  const [forecastHour, setForecastHour] = useState(0);

  const weatherLayers: WeatherLayer[] = [
    {
      id: "wind",
      name: "Wind",
      icon: <Wind className="h-4 w-4" />,
      description: "Wind speed and direction",
      available: true,
    },
    {
      id: "waves",
      name: "Waves",
      icon: <Waves className="h-4 w-4" />,
      description: "Wave height and period",
      available: true,
    },
    {
      id: "precipitation",
      name: "Precipitation",
      icon: <Droplets className="h-4 w-4" />,
      description: "Rain and snow forecast",
      available: true,
    },
    {
      id: "temperature",
      name: "Temperature",
      icon: <ThermometerSun className="h-4 w-4" />,
      description: "Air and sea temperature",
      available: true,
    },
    {
      id: "pressure",
      name: "Pressure",
      icon: <Cloud className="h-4 w-4" />,
      description: "Atmospheric pressure",
      available: true,
    },
    {
      id: "visibility",
      name: "Visibility",
      icon: <Eye className="h-4 w-4" />,
      description: "Visibility conditions",
      available: false,
    },
  ];

  const regions: Region[] = [
    { value: "northeast-atlantic", label: "Northeast Atlantic" },
    { value: "northwest-atlantic", label: "Northwest Atlantic" },
    { value: "caribbean", label: "Caribbean" },
    { value: "mediterranean", label: "Mediterranean" },
    { value: "north-pacific", label: "North Pacific" },
    { value: "south-pacific", label: "South Pacific" },
  ];

  useEffect(() => {
    track("page_view", { page: "weather" });
  }, [track]);

  const {
    data: weatherData = null,
    isFetching: loading,
    refetch: refetchWeather,
  } = useQuery<WeatherData>({
    queryKey: ["weather-map", selectedLayer, region, forecastHour],
    queryFn: async () => {
      // SAMPLE preview only — fixed values, never randomized. See file header.
      trackFeature("weather_layer_viewed", {
        layer: selectedLayer,
        region,
        forecastHour,
      });

      return SAMPLE_WEATHER;
    },
    staleTime: Infinity,
  });

  // No live marine-warning source is wired. We do NOT fabricate warnings —
  // an empty list renders nothing rather than inventing gale/small-craft alerts.
  const warnings: MarineWarning[] = [];

  const handleExport = () => {
    trackFeature("weather_map_exported", { layer: selectedLayer, region });
    // TODO: Implement export functionality
  };

  return (
    <div className="flex-1 space-y-6 p-4 md:p-8 pt-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-display text-3xl md:text-4xl font-bold tracking-tight">
            Weather Maps
          </h1>
          <p className="text-muted-foreground">
            Interactive marine weather visualization
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            onClick={() => refetchWeather()}
            disabled={loading}
          >
            <RefreshCw
              className={`h-4 w-4 mr-2 ${loading ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
          {features.weatherExport && (
            <Button onClick={handleExport}>
              <Download className="h-4 w-4 mr-2" />
              Export
            </Button>
          )}
        </div>
      </div>

      {/* Permanent, unmistakable sample-data disclaimer. This page shows
          illustrative values only, not live marine weather. */}
      <div
        role="alert"
        className="rounded-md border border-warning/60 bg-warning/10 p-4"
      >
        <p className="font-semibold text-warning flex items-center gap-2">
          <AlertTriangle className="h-4 w-4" />
          Sample data — not for navigation
        </p>
        <p className="text-sm text-muted-foreground mt-1">
          This map shows fixed sample values to preview the interface. It is not
          live marine weather and must never be used to make navigation
          decisions. For real, source-attributed forecasts, use the{" "}
          <Link href="/planner" className="text-primary hover:underline">
            Passage Planner
          </Link>
          .
        </p>
      </div>

      <MarineWarningsCard warnings={warnings} />

      <WeatherControls
        regions={regions}
        region={region}
        onRegionChange={setRegion}
        weatherLayers={weatherLayers}
        selectedLayer={selectedLayer}
        onLayerChange={setSelectedLayer}
        forecastHour={forecastHour}
        onForecastHourChange={setForecastHour}
      />

      {/* Map Area */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
        <div className="lg:col-span-3">
          <WeatherMap
            loading={loading}
            weatherLayers={weatherLayers}
            selectedLayer={selectedLayer}
          />
        </div>

        <WeatherSidebar
          weatherData={weatherData}
          weatherLayers={weatherLayers}
          selectedLayer={selectedLayer}
          onSelectLayer={setSelectedLayer}
        />
      </div>

      {/* Sample-data reminder (no live timestamp — nothing here is live). */}
      <div className="text-center text-sm text-muted-foreground">
        Sample preview — values are illustrative, not a live forecast.
      </div>
    </div>
  );
}
