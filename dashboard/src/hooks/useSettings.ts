import { useQuery } from '@tanstack/react-query';
import { settingsApi, whatsappApi } from '../services/api';

/** Server limits and defaults (delays, sizes, default country). */
export function useSettings() {
  return useQuery({ queryKey: ['settings'], queryFn: () => settingsApi.get(), staleTime: 60_000 });
}

/** WhatsApp connection state, shared by every page that needs it. */
export function useWhatsAppStatus(refetchInterval = 5000) {
  return useQuery({
    queryKey: ['whatsapp-status'],
    queryFn: () => whatsappApi.status(),
    refetchInterval,
    retry: false,
  });
}
