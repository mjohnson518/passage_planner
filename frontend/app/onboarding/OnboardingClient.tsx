'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../contexts/AuthContext';
import { WelcomeStep } from '../components/onboarding/steps/WelcomeStep';
import { BoatSetupStep } from '../components/onboarding/steps/BoatSetupStep';
import { PreferencesStep } from '../components/onboarding/steps/PreferencesStep';
import { TutorialStep } from '../components/onboarding/steps/TutorialStep';
import { CompletionStep } from '../components/onboarding/steps/CompletionStep';
import { Progress } from '../components/ui/progress';
import { Button } from '../components/ui/button';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import { authedFetch } from '../lib/apiClient';

interface OnboardingData {
  boatName?: string;
  boatType?: 'sailboat' | 'powerboat' | 'catamaran';
  boatLength?: number;
  sailingExperience?: 'beginner' | 'intermediate' | 'advanced' | 'professional';
  homePort?: string;
  preferences: {
    avoidNightSailing: boolean;
    maxWindSpeed: number;
    maxWaveHeight: number;
    notificationPreferences: {
      weatherAlerts: boolean;
      passageReminders: boolean;
      safetyUpdates: boolean;
      marketing: boolean;
    };
  };
}

export default function OnboardingClient() {
  const { user, loading: authLoading } = useAuth();
  const { push } = useRouter();
  const [currentStep, setCurrentStep] = useState(0);
  const [onboardingData, setOnboardingData] = useState<OnboardingData>({
    preferences: {
      avoidNightSailing: false,
      maxWindSpeed: 25,
      maxWaveHeight: 6,
      notificationPreferences: {
        weatherAlerts: true,
        passageReminders: true,
        safetyUpdates: true,
        marketing: false,
      },
    },
  });

  const steps = [
    { id: 'welcome', title: 'Welcome' },
    { id: 'boat', title: 'Your Boat' },
    { id: 'preferences', title: 'Preferences' },
    { id: 'tutorial', title: 'Quick Tour' },
    { id: 'completion', title: 'All Set!' },
  ];

  useEffect(() => {
    if (!authLoading && !user) {
      push('/login?redirect=/onboarding');
    }
  }, [authLoading, user, push]);

  const handleNext = () => {
    if (currentStep < steps.length - 1) {
      setCurrentStep((prev) => prev + 1);
    }
  };

  const handlePrevious = () => {
    if (currentStep > 0) {
      setCurrentStep((prev) => prev - 1);
    }
  };

  const handleComplete = async () => {
    try {
      // Save onboarding data to profile. Must round-trip successfully BEFORE
      // proceeding — the vessel data collected here is otherwise lost. Uses the
      // real PUT /api/profile route (not the nonexistent /api/user/profile).
      const response = await authedFetch('/api/profile', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sailing_experience: onboardingData.sailingExperience,
          boat_type: onboardingData.boatType,
          boat_name: onboardingData.boatName,
          boat_length: onboardingData.boatLength,
          home_port: onboardingData.homePort,
          preferences: onboardingData.preferences,
          onboarding_completed: true,
        }),
      });

      if (!response.ok) {
        throw new Error('Failed to save profile');
      }

      // Persist the user's primary vessel to /api/vessels so the planner
      // immediately knows their real LOA/type/home-port (fixes onboarding loop).
      if (onboardingData.boatName?.trim()) {
        try {
          await authedFetch('/api/vessels', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: onboardingData.boatName.trim(),
              vessel_type: onboardingData.boatType ?? 'sailboat',
              length_ft: onboardingData.boatLength ?? 36,
              home_port: onboardingData.homePort ?? undefined,
            }),
          });
        } catch {
          // Non-fatal if user is on Harbor free and vessel creation hits a soft limit
        }
      }

      // Track onboarding completion (best-effort — never blocks completion).
      try {
        await authedFetch('/api/analytics/track', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            event: 'onboarding_completed',
            properties: {
              sailing_experience: onboardingData.sailingExperience,
              boat_type: onboardingData.boatType,
            },
          }),
        });
      } catch {
        // analytics is non-critical
      }

      toast.success('Welcome aboard! Your vessel profile is ready.');
      push('/planner');
    } catch (error) {
      toast.error('Failed to complete onboarding. Please try again.');
    }
  };

  const handleSkip = async () => {
    try {
      // Mark onboarding as skipped against the real profile route.
      const response = await authedFetch('/api/profile', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          onboarding_completed: true,
          onboarding_skipped: true,
        }),
      });
      if (!response.ok) {
        throw new Error('Failed to save profile');
      }
      push('/dashboard');
    } catch (error) {
      toast.error("Couldn't save just now — you can finish setup later.");
      push('/dashboard');
    }
  };

  const updateData = (data: Partial<OnboardingData>) => {
    setOnboardingData({ ...onboardingData, ...data });
  };

  const progressPercentage = ((currentStep + 1) / steps.length) * 100;

  if (!user) {
    return null;
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-background to-secondary/20">
      <div className="container mx-auto px-4 py-8">
        <div className="max-w-2xl mx-auto">
          {/* Progress bar */}
          <div className="mb-8">
            <div className="flex justify-between items-center mb-2">
              <h2 className="text-sm font-medium text-muted-foreground">
                Step {currentStep + 1} of {steps.length}: {steps[currentStep].title}
              </h2>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleSkip}
                className="text-muted-foreground hover:text-foreground"
              >
                Skip
              </Button>
            </div>
            <Progress value={progressPercentage} className="h-2" />
          </div>

          {/* Step content */}
          <div className="bg-card rounded-lg shadow-maritime p-8 border border-border">
            {currentStep === 0 && (
              <WelcomeStep
                userName={
                  (user as any)?.display_name ||
                  (user as any)?.user_metadata?.display_name ||
                  user.email?.split('@')[0] ||
                  'Sailor'
                }
              />
            )}

            {currentStep === 1 && <BoatSetupStep data={onboardingData} onUpdate={updateData} />}

            {currentStep === 2 && <PreferencesStep data={onboardingData} onUpdate={updateData} />}

            {currentStep === 3 && <TutorialStep />}

            {currentStep === 4 && <CompletionStep data={onboardingData} />}
          </div>

          {/* Navigation buttons */}
          <div className="flex justify-between mt-8">
            <Button
              variant="outline"
              onClick={handlePrevious}
              disabled={currentStep === 0}
              className="flex items-center gap-2"
            >
              <ChevronLeft className="h-4 w-4" />
              Previous
            </Button>

            {currentStep < steps.length - 1 ? (
              <Button onClick={handleNext} className="flex items-center gap-2">
                Next
                <ChevronRight className="h-4 w-4" />
              </Button>
            ) : (
              <Button onClick={handleComplete} className="flex items-center gap-2">
                Start Planning
                <ChevronRight className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
