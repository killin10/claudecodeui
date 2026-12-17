import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { IS_PLATFORM } from '@/shared/utils';
import { Button } from '@/shared/ui/Button';
import AuthScreenLayout from '@/modules/auth/AuthScreenLayout';
import { useAuth } from '@/modules/auth/context/AuthContext';
import { Onboarding } from '@/modules/onboarding';
import AuthLoadingScreen from '@/modules/auth/AuthLoadingScreen';
import LoginForm from '@/modules/auth/LoginForm';
import SetupForm from '@/modules/auth/SetupForm';

type ProtectedRouteProps = {
  children: ReactNode;
};

/** Used by App to gate the routed application behind setup, login and onboarding. */
export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const { t } = useTranslation('auth');
  const {
    user,
    isLoading,
    authCheckFailed,
    retryAuthCheck,
    needsSetup,
    hasCompletedOnboarding,
    refreshOnboardingStatus,
  } = useAuth();

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  if (IS_PLATFORM) {
    if (!hasCompletedOnboarding) {
      return <Onboarding onComplete={refreshOnboardingStatus} />;
    }

    return <>{children}</>;
  }

  if (authCheckFailed) {
    return (
      <AuthScreenLayout
        title={t('reconnect.title')}
        description={t('reconnect.description')}
        footerText={t('reconnect.footerText')}
      >
        <Button type="button" size="lg" className="w-full rounded-xl" onClick={retryAuthCheck}>
          {t('common:buttons.retry')}
        </Button>
      </AuthScreenLayout>
    );
  }

  if (needsSetup) {
    return <SetupForm />;
  }

  if (!user) {
    return <LoginForm />;
  }

  if (!hasCompletedOnboarding) {
    return <Onboarding onComplete={refreshOnboardingStatus} />;
  }

  return <>{children}</>;
}
