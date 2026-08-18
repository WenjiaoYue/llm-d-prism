export function optimizationAccess({ isConfigured, isLoading, isAuthenticated, permission }) {
  if (isLoading) return { state: 'loading' };
  if (!isConfigured || permission === 'user' || permission === 'admin') return { state: 'allowed' };
  if (!isAuthenticated) return { state: 'sign-in-required' };
  return { state: 'forbidden' };
}