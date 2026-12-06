import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Loader2, LogOut, RefreshCw, XCircle } from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useWhatsAppStatus } from '../hooks/useSettings';
import { whatsappApi } from '../services/api';
import { errorMessage } from '../utils/format';
import './Connection.css';

export function Connection() {
  const { t } = useTranslation();
  useDocumentTitle(t('connection.title'));
  const toast = useToast();
  const queryClient = useQueryClient();
  const statusQuery = useWhatsAppStatus(3000);

  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState('');
  const [qrLoading, setQrLoading] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const loggedIn = Boolean(statusQuery.data?.is_logged_in);
  const unavailable = statusQuery.isError;
  const hasStatus = Boolean(statusQuery.data);

  const loadQr = useCallback(async () => {
    setQrLoading(true);
    setQrError('');
    try {
      const data = await whatsappApi.qr();
      setQrUrl(data.qrImageUrl);
    } catch (err) {
      setQrError(errorMessage(t, err));
      setQrUrl(null);
    } finally {
      setQrLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (loggedIn || unavailable || !hasStatus) {
      setQrUrl(null);
      return;
    }
    void loadQr();
    // A WhatsApp QR code expires after about 20 seconds.
    const timer = setInterval(() => void loadQr(), 25_000);
    return () => clearInterval(timer);
  }, [loggedIn, unavailable, hasStatus, loadQr]);

  const handleLogout = async () => {
    if (!window.confirm(t('connection.logoutConfirm'))) return;
    setLoggingOut(true);
    try {
      await whatsappApi.logout();
      toast.success(t('connection.logoutDone'));
      await queryClient.invalidateQueries({ queryKey: ['whatsapp-status'] });
    } catch (err) {
      toast.error(errorMessage(t, err));
    } finally {
      setLoggingOut(false);
    }
  };

  const statusText = (() => {
    if (unavailable) return t('connection.statusUnavailable');
    if (!statusQuery.data) return t('common.loading');
    if (statusQuery.data.is_logged_in) return t('connection.statusConnected');
    if (statusQuery.data.is_connected) return t('connection.statusPartial');
    return t('connection.statusDisconnected');
  })();

  return (
    <div className="campaign-product-page sessions-page">
      <PageHeader title={t('connection.title')} subtitle={t('connection.subtitle')} />

      <div className="session-card connection-card">
        <div className="connection-status" role="status">
          {loggedIn ? (
            <CheckCircle2 color="var(--primary)" size={22} aria-hidden="true" />
          ) : (
            <XCircle color="var(--text-secondary)" size={22} aria-hidden="true" />
          )}
          <div>
            <strong>{loggedIn ? t('common.connected') : t('common.disconnected')}</strong>
            <p className="hint">{statusText}</p>
          </div>
        </div>

        {!loggedIn && !unavailable && statusQuery.data && (
          <div className="connection-qr">
            <p className="hint">{t('connection.qrHint')}</p>
            {qrLoading && !qrUrl && (
              <div className="connection-qr__loading">
                <Loader2 className="animate-spin" size={28} aria-hidden="true" />
                <p>{t('connection.loadingQr')}</p>
              </div>
            )}
            {qrError && <p className="error-text">{qrError}</p>}
            {qrUrl && <img src={qrUrl} alt="WhatsApp QR code" className="connection-qr__image" />}
            <div>
              <button type="button" className="btn-secondary" onClick={() => void loadQr()} disabled={qrLoading}>
                <RefreshCw size={16} aria-hidden="true" /> {t('connection.refreshQr')}
              </button>
            </div>
          </div>
        )}

        {unavailable && (
          <div className="connection-qr">
            <button type="button" className="btn-secondary" onClick={() => void statusQuery.refetch()}>
              <RefreshCw size={16} aria-hidden="true" /> {t('common.retry')}
            </button>
          </div>
        )}

        {loggedIn && (
          <div className="connection-actions">
            <button type="button" className="btn-danger" onClick={() => void handleLogout()} disabled={loggingOut}>
              {loggingOut ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : <LogOut size={16} aria-hidden="true" />}
              {t('connection.logout')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
