import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  FileText,
  FileUp,
  Film,
  GripVertical,
  ImageIcon,
  Loader2,
  Megaphone,
  Paperclip,
  Type,
  Upload,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { ScreenStatus } from '../components/ScreenStatus';
import { useToast } from '../components/Toast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useSettings, useWhatsAppStatus } from '../hooks/useSettings';
import {
  campaignsApi,
  phonesApi,
  whatsappApi,
  type MediaKind,
  type NormalizedList,
  type Settings,
  type TextPosition,
  type WaContact,
} from '../services/api';
import { estimateCampaignMinutes, parseContactsText, splitPhoneLines } from '../utils/campaignContacts';
import { errorMessage, formatBytes, formatDuration, formatPhone, formatSeconds } from '../utils/format';
import './Campaigns.css';

type Step = 1 | 2 | 3;
type ContactSource = 'paste' | 'file' | 'contacts';
type MessageKind = 'text' | MediaKind;

function extensionOf(name: string): string {
  const match = /\.[^.]+$/.exec(name.toLowerCase());
  return match ? match[0] : '';
}

function kindOf(file: File, settings: Settings): MediaKind | null {
  const ext = extensionOf(file.name);
  for (const kind of ['image', 'video', 'file'] as const) {
    if (settings.extensions[kind].includes(ext)) return kind;
  }
  return null;
}

function fileKey(file: File): string {
  return `${file.name}\0${file.size}\0${file.lastModified}`;
}

function countryName(code: string | null, language: string): string {
  if (!code) return '';
  try {
    return new Intl.DisplayNames([language], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function NewCampaign() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('wizard.title'));
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const settingsQuery = useSettings();
  const statusQuery = useWhatsAppStatus();
  const connected = Boolean(statusQuery.data?.is_logged_in);

  const [step, setStep] = useState<Step>(1);
  const [source, setSource] = useState<ContactSource>('paste');
  const [pasteText, setPasteText] = useState('');
  const [checked, setChecked] = useState<NormalizedList | null>(null);
  const [checking, setChecking] = useState(false);
  const [waContacts, setWaContacts] = useState<WaContact[]>([]);
  const [hiddenContacts, setHiddenContacts] = useState(0);
  const [contactsLoaded, setContactsLoaded] = useState(false);
  const [selectedContacts, setSelectedContacts] = useState<Set<string>>(new Set());
  const [contactSearch, setContactSearch] = useState('');
  const [loadingContacts, setLoadingContacts] = useState(false);
  const [messageKind, setMessageKind] = useState<MessageKind>('text');
  const [textPosition, setTextPosition] = useState<TextPosition>('after');
  const [message, setMessage] = useState('');
  const [mediaFiles, setMediaFiles] = useState<File[]>([]);
  // Keyed by file, so a preview stays with its photo while the list is reordered.
  const [previewUrls, setPreviewUrls] = useState<Map<File, string>>(new Map());
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);

  const settings = settingsQuery.data;

  useEffect(() => {
    const urls = new Map<File, string>();
    for (const file of mediaFiles) if (file.type.startsWith('image/')) urls.set(file, URL.createObjectURL(file));
    setPreviewUrls(urls);
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
    };
  }, [mediaFiles]);

  /** Numbers that will really be in the campaign: valid and not excluded. */
  const phones = useMemo(() => {
    if (!checked) return [];
    const excluded = new Set(checked.optedOut);
    return checked.valid.filter(p => !excluded.has(p));
  }, [checked]);

  const filteredContacts = useMemo(() => {
    const q = contactSearch.trim().toLowerCase();
    if (!q) return waContacts;
    const digits = q.replace(/\D/g, '');
    return waContacts.filter(c => c.name.toLowerCase().includes(q) || (digits !== '' && c.phone.includes(digits)));
  }, [waContacts, contactSearch]);

  if (settingsQuery.isLoading) {
    return (
      <div className="campaign-product-page">
        <ScreenStatus kind="loading" title={t('common.loading')} />
      </div>
    );
  }
  if (!settings) {
    return (
      <div className="campaign-product-page">
        <ScreenStatus
          kind="error"
          title={t('common.loadError')}
          description={errorMessage(t, settingsQuery.error)}
          action={
            <button type="button" className="btn-secondary" onClick={() => void settingsQuery.refetch()}>
              {t('common.retry')}
            </button>
          }
        />
      </div>
    );
  }

  // A caption is cut at 1024 characters by WhatsApp; a separate text message is not.
  const maxMessage =
    messageKind === 'text' || textPosition !== 'caption' ? settings.maxTextLength : settings.maxCaptionLength;

  const checkLines = async (lines: string[]) => {
    if (lines.length === 0) {
      setError(t('wizard.errors.noNumbers'));
      return;
    }
    setChecking(true);
    setError('');
    try {
      const result = await phonesApi.normalize(lines);
      setChecked(result);
      if (result.valid.length === 0) setError(t('wizard.errors.noNumbers'));
    } catch (err) {
      setChecked(null);
      setError(errorMessage(t, err));
    } finally {
      setChecking(false);
    }
  };

  const onFile = async (file: File | null) => {
    if (!file) return;
    const lines = parseContactsText(await file.text());
    if (lines.length === 0) {
      setError(t('wizard.errors.fileEmpty'));
      return;
    }
    setPasteText(lines.join('\n'));
    await checkLines(lines);
  };

  const loadContacts = async () => {
    setLoadingContacts(true);
    setError('');
    try {
      const data = await whatsappApi.contacts();
      setWaContacts(data.contacts);
      setHiddenContacts(data.hidden);
      setSelectedContacts(new Set());
      setContactsLoaded(true);
    } catch (err) {
      setError(errorMessage(t, err));
    } finally {
      setLoadingContacts(false);
    }
  };

  const toggleContact = (phone: string) => {
    setSelectedContacts(current => {
      const next = new Set(current);
      if (next.has(phone)) next.delete(phone);
      else next.add(phone);
      return next;
    });
  };

  const mediaProblem = (file: File, kind: MediaKind): string => {
    const actual = kindOf(file, settings);
    if (!actual) return t('wizard.errors.fileType');
    if (actual !== kind) return t('wizard.errors.wrongMediaType');
    const maxMb = settings.maxMb[kind];
    if (file.size > maxMb * 1024 * 1024) return t('wizard.errors.fileTooLarge', { max: maxMb });
    return '';
  };

  const addMediaFiles = (list: FileList | null) => {
    if (!list || list.length === 0 || messageKind === 'text') return;
    const incoming = Array.from(list);
    if (messageKind !== 'image') {
      const problem = mediaProblem(incoming[0], messageKind);
      setError(problem);
      if (!problem) setMediaFiles([incoming[0]]);
      return;
    }
    const next = [...mediaFiles];
    const seen = new Set(next.map(fileKey));
    let problem = '';
    for (const file of incoming) {
      const issue = mediaProblem(file, 'image');
      if (issue) {
        problem = issue;
        continue;
      }
      if (seen.has(fileKey(file))) continue;
      if (next.length >= settings.maxImages) {
        problem = t('wizard.errors.tooManyImages', { max: settings.maxImages });
        break;
      }
      next.push(file);
      seen.add(fileKey(file));
    }
    setError(problem);
    setMediaFiles(next);
  };

  const changeMessageKind = (kind: MessageKind) => {
    setMessageKind(kind);
    setError('');
    setMediaFiles([]);
  };

  const goToReview = () => {
    if (messageKind === 'text' && !message.trim()) {
      setError(t('wizard.errors.noMessage'));
      return;
    }
    if (messageKind !== 'text' && mediaFiles.length === 0) {
      setError(t('wizard.errors.needMedia'));
      return;
    }
    if (message.length > maxMessage) {
      setError(t('apiErrors.message_too_long', { max: maxMessage }));
      return;
    }
    setError('');
    setStep(3);
  };

  const startCampaign = async () => {
    if (phones.length === 0) {
      setError(t('wizard.errors.noNumbers'));
      return;
    }
    setStarting(true);
    setError('');
    try {
      // Always "+digits": the server must never re-read them with the default country.
      const created = await campaignsApi.create({
        message: message.trim(),
        phones: phones.map(formatPhone),
        media: messageKind === 'text' ? [] : mediaFiles,
        textPosition,
      });
      await queryClient.invalidateQueries({ queryKey: ['campaigns'] });
      toast.success(t('wizard.created'));
      navigate(`/campaigns/${created.id}`);
    } catch (err) {
      setError(errorMessage(t, err));
    } finally {
      setStarting(false);
    }
  };

  const extraPhotos = messageKind === 'image' ? Math.max(0, mediaFiles.length - 1) : 0;
  const estimate = estimateCampaignMinutes(phones.length, settings.delayMinMs, settings.delayMaxMs, extraPhotos);
  const country = countryName(settings.defaultCountry, i18n.language);
  const mediaHintKey =
    messageKind === 'image' ? 'wizard.fields.imageHint' : messageKind === 'video' ? 'wizard.fields.videoHint' : 'wizard.fields.docHint';
  const mediaKindForHint: MediaKind = messageKind === 'text' ? 'file' : messageKind;

  /** Moves a file to another place in the list: the order of the list is the sending order. */
  const moveMedia = (from: number, to: number) => {
    if (from === to || to < 0 || to >= mediaFiles.length) return;
    setMediaFiles(current => {
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  const attachedFiles = (editable: boolean) => {
    const sortable = editable && mediaFiles.length > 1;
    return mediaFiles.map((file, index) => {
      const kind = kindOf(file, settings) ?? 'file';
      const preview = previewUrls.get(file);
      const classes = [
        'media-attach-preview',
        editable ? '' : 'review-media',
        sortable ? 'is-sortable' : '',
        dragIndex === index ? 'is-dragging' : '',
        dropIndex === index && dragIndex !== null && dragIndex !== index ? 'is-drop-target' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return (
        <div
          className={classes}
          key={fileKey(file)}
          draggable={sortable}
          onDragStart={
            sortable
              ? e => {
                  setDragIndex(index);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', String(index));
                }
              : undefined
          }
          onDragOver={
            sortable
              ? e => {
                  if (dragIndex === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dropIndex !== index) setDropIndex(index);
                }
              : undefined
          }
          onDrop={
            sortable
              ? e => {
                  e.preventDefault();
                  if (dragIndex !== null) moveMedia(dragIndex, index);
                  setDragIndex(null);
                  setDropIndex(null);
                }
              : undefined
          }
          onDragEnd={
            sortable
              ? () => {
                  setDragIndex(null);
                  setDropIndex(null);
                }
              : undefined
          }
        >
          {sortable && <GripVertical size={18} className="media-drag-handle" aria-hidden="true" />}
          {mediaFiles.length > 1 && <span className="media-order">{index + 1}</span>}
          {preview ? (
            <img src={preview} alt="" draggable={false} />
          ) : kind === 'video' ? (
            <Film size={28} aria-hidden="true" />
          ) : (
            <FileText size={28} aria-hidden="true" />
          )}
          <div className="media-attach-meta">
            <strong>{file.name}</strong>
            <span>
              {t(`wizard.mediaKind.${kind}`)} · {formatBytes(file.size)}
            </span>
          </div>
          {sortable && (
            <div className="media-move">
              <button
                type="button"
                className="btn-icon"
                disabled={index === 0}
                onClick={() => moveMedia(index, index - 1)}
                aria-label={t('wizard.fields.moveUp', { name: file.name })}
                title={t('wizard.fields.moveUp', { name: file.name })}
              >
                <ArrowUp size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="btn-icon"
                disabled={index === mediaFiles.length - 1}
                onClick={() => moveMedia(index, index + 1)}
                aria-label={t('wizard.fields.moveDown', { name: file.name })}
                title={t('wizard.fields.moveDown', { name: file.name })}
              >
                <ArrowDown size={16} aria-hidden="true" />
              </button>
            </div>
          )}
          {editable ? (
            <button
              type="button"
              className="btn-secondary media-attach-remove"
              onClick={() => {
                setMediaFiles(current => current.filter((_, i) => i !== index));
                setError('');
              }}
            >
              <X size={16} aria-hidden="true" /> {t('wizard.fields.attachmentRemove')}
            </button>
          ) : null}
        </div>
      );
    });
  };

  const kindTabs: Array<{ kind: MessageKind; icon: typeof Type }> = [
    { kind: 'text', icon: Type },
    { kind: 'image', icon: ImageIcon },
    { kind: 'video', icon: Film },
    { kind: 'file', icon: FileText },
  ];
  const sourceTabs: Array<{ key: ContactSource; icon: typeof Upload }> = [
    { key: 'paste', icon: Upload },
    { key: 'file', icon: FileUp },
    { key: 'contacts', icon: Users },
  ];

  return (
    <div className="campaign-product-page campaigns-page">
      <PageHeader title={t('wizard.title')} subtitle={t('wizard.subtitle')} />

      <ol className="campaign-steps" aria-label={t('wizard.stepsLabel')}>
        {([1, 2, 3] as Step[]).map(n => (
          <li key={n} className={step === n ? 'active' : step > n ? 'done' : ''} aria-current={step === n ? 'step' : undefined}>
            <span>{n}</span> {t(`wizard.steps.${n}`)}
          </li>
        ))}
      </ol>

      {!connected && !statusQuery.isLoading && (
        <div className="campaign-notice" role="status">
          <AlertTriangle size={18} aria-hidden="true" />
          <span>
            {t('wizard.notConnected')} <Link to="/connection">{t('wizard.goToConnection')}</Link>
          </span>
        </div>
      )}

      {error && (
        <div className="campaign-error" role="alert">
          <XCircle size={18} aria-hidden="true" /> {error}
        </div>
      )}

      {step === 1 && (
        <section className="campaign-card">
          <div className="source-tabs" role="tablist">
            {sourceTabs.map(({ key, icon: Icon }) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={source === key}
                className={source === key ? 'active' : ''}
                onClick={() => {
                  setSource(key);
                  setError('');
                }}
              >
                <Icon size={16} aria-hidden="true" /> {t(`wizard.source.${key}`)}
              </button>
            ))}
          </div>

          {source === 'paste' && (
            <>
              <label htmlFor="numbers">{t('wizard.fields.numbers')}</label>
              <textarea
                id="numbers"
                rows={10}
                value={pasteText}
                onChange={e => {
                  setPasteText(e.target.value);
                  setChecked(null);
                }}
                placeholder={t('wizard.fields.numbersPlaceholder')}
                disabled={checking}
              />
              <p className="hint">
                {settings.defaultCountry
                  ? t('wizard.fields.numbersHintCountry', { country })
                  : t('wizard.fields.numbersHintNoCountry')}
              </p>
              <button
                type="button"
                className="btn-secondary"
                disabled={checking || !pasteText.trim()}
                onClick={() => void checkLines(splitPhoneLines(pasteText))}
              >
                {checking ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : null}
                {checking ? t('wizard.check.checking') : t('wizard.check.action')}
              </button>
            </>
          )}

          {source === 'file' && (
            <>
              <label className={`file-drop ${checking ? 'is-disabled' : ''}`}>
                <input
                  type="file"
                  accept=".csv,.txt,text/csv,text/plain"
                  disabled={checking}
                  onChange={e => {
                    void onFile(e.target.files?.[0] ?? null);
                    e.currentTarget.value = '';
                  }}
                />
                {checking ? <Loader2 className="animate-spin" size={28} aria-hidden="true" /> : <FileUp size={28} aria-hidden="true" />}
                <span>{checking ? t('wizard.check.checking') : t('wizard.fields.fileHint')}</span>
              </label>
              <p className="hint">
                {settings.defaultCountry
                  ? t('wizard.fields.numbersHintCountry', { country })
                  : t('wizard.fields.numbersHintNoCountry')}
              </p>
            </>
          )}

          {source === 'contacts' && (
            <div className="contacts-panel">
              {!connected ? (
                <p className="hint">{t('wizard.contacts.needConnection')}</p>
              ) : (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={loadingContacts}
                  onClick={() => void loadContacts()}
                >
                  {loadingContacts ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : <Users size={16} aria-hidden="true" />}
                  {loadingContacts ? t('wizard.contacts.loading') : t('wizard.contacts.load')}
                </button>
              )}

              {contactsLoaded && waContacts.length === 0 && <p className="hint">{t('wizard.contacts.empty')}</p>}
              {contactsLoaded && hiddenContacts > 0 && (
                <p className="hint">{t('wizard.contacts.hidden', { count: hiddenContacts })}</p>
              )}

              {waContacts.length > 0 && (
                <>
                  <p className="recipients-count">{t('wizard.contacts.ready', { count: waContacts.length })}</p>
                  <input
                    type="search"
                    className="contact-search"
                    value={contactSearch}
                    onChange={e => setContactSearch(e.target.value)}
                    placeholder={t('wizard.fields.contactSearch')}
                    aria-label={t('wizard.fields.contactSearch')}
                  />
                  <div className="contact-toolbar">
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => setSelectedContacts(new Set(filteredContacts.map(c => c.phone)))}
                    >
                      {t('wizard.contacts.selectAll')}
                    </button>
                    <button type="button" className="btn-link" onClick={() => setSelectedContacts(new Set())}>
                      {t('wizard.contacts.selectNone')}
                    </button>
                    <span>{t('wizard.contacts.selected', { count: selectedContacts.size })}</span>
                  </div>
                  <ul className="contact-list">
                    {filteredContacts.map(contact => (
                      <li key={contact.phone}>
                        <label>
                          <input
                            type="checkbox"
                            checked={selectedContacts.has(contact.phone)}
                            onChange={() => toggleContact(contact.phone)}
                          />
                          <span>
                            <strong>{contact.name}</strong>
                            <em>{formatPhone(contact.phone)}</em>
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={selectedContacts.size === 0 || checking}
                    onClick={() => void checkLines([...selectedContacts].map(formatPhone))}
                  >
                    {checking ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : null}
                    {t('wizard.contacts.useSelection')}
                  </button>
                </>
              )}
            </div>
          )}

          {checked && (
            <div className="verify-summary" role="status">
              <p className="recipients-count">{t('wizard.check.valid', { count: phones.length })}</p>
              {checked.duplicates > 0 && <p className="hint">{t('wizard.check.duplicates', { count: checked.duplicates })}</p>}
              {checked.optedOut.length > 0 && (
                <p className="hint">{t('wizard.check.optedOut', { count: checked.optedOut.length })}</p>
              )}
              {checked.invalid.length > 0 && (
                <details>
                  <summary>{t('wizard.check.invalid', { count: checked.invalid.length })}</summary>
                  <p className="hint skipped-list">{checked.invalid.join(', ')}</p>
                </details>
              )}
              <p className="hint">{t('wizard.check.notice')}</p>
            </div>
          )}

          <div className="step-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={phones.length === 0 || checking}
              onClick={() => {
                setError('');
                setStep(2);
              }}
            >
              {t('common.next')} <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {step === 2 && (
        <section className="campaign-card">
          <div className="source-tabs message-type-tabs" role="tablist">
            {kindTabs.map(({ kind, icon: Icon }) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={messageKind === kind}
                className={messageKind === kind ? 'active' : ''}
                onClick={() => changeMessageKind(kind)}
              >
                <Icon size={16} aria-hidden="true" /> {t(`wizard.messageTypes.${kind}`)}
              </button>
            ))}
          </div>

          {messageKind !== 'text' && (
            <>
              <p className="media-attach-label">{t('wizard.fields.attachment')}</p>
              <p className="hint">
                {t(mediaHintKey, {
                  ext: settings.extensions[mediaKindForHint].join(', '),
                  mb: settings.maxMb[mediaKindForHint],
                  max: settings.maxImages,
                })}
              </p>
              {mediaFiles.length > 1 && <p className="hint">{t('wizard.fields.reorderHint')}</p>}
              {mediaFiles.length > 0 ? <div className="media-attach-list">{attachedFiles(true)}</div> : null}
              <label className="file-drop media-drop">
                <input
                  type="file"
                  accept={settings.extensions[messageKind].join(',')}
                  multiple={messageKind === 'image'}
                  onChange={e => {
                    addMediaFiles(e.target.files);
                    e.currentTarget.value = '';
                  }}
                />
                <Paperclip size={20} aria-hidden="true" />
                <span>
                  {mediaFiles.length === 0
                    ? t('wizard.fields.attachmentChoose')
                    : messageKind === 'image'
                      ? t('wizard.fields.attachmentAdd')
                      : t('wizard.fields.attachmentChange')}
                </span>
              </label>
            </>
          )}
          {messageKind !== 'text' && (
            <fieldset className="order-choice">
              <legend className="field-label">{t('wizard.order.label')}</legend>
              {(['after', 'before', 'caption'] as const).map(position => (
                <label key={position}>
                  <input
                    type="radio"
                    name="text-position"
                    value={position}
                    checked={textPosition === position}
                    onChange={() => setTextPosition(position)}
                  />
                  {t(`wizard.order.${position}`)}
                </label>
              ))}
            </fieldset>
          )}
          <label htmlFor="message" className="field-label">
            {t('wizard.fields.message')}
          </label>
          <textarea
            id="message"
            rows={messageKind === 'text' ? 8 : 5}
            maxLength={maxMessage}
            value={message}
            onChange={e => setMessage(e.target.value)}
            placeholder={messageKind === 'text' ? t('wizard.fields.messagePlaceholder') : t('wizard.fields.captionPlaceholder')}
          />
          <p className="hint">
            {messageKind !== 'text'
              ? `${textPosition === 'caption' ? t('wizard.fields.captionHint', { max: maxMessage }) : t('wizard.order.separateHint', { max: maxMessage })} `
              : ''}
            {t('wizard.fields.charCount', { count: message.length, max: maxMessage })}
          </p>

          <div className="step-actions">
            <button type="button" className="btn-secondary" onClick={() => setStep(1)}>
              <ChevronLeft size={16} aria-hidden="true" /> {t('common.back')}
            </button>
            <button type="button" className="btn-primary" onClick={goToReview}>
              {t('common.next')} <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {step === 3 && (
        <section className="campaign-card">
          <h3>
            <Megaphone size={18} aria-hidden="true" /> {t('wizard.review.recipients')}
          </h3>
          <p>{t('wizard.review.recipientsCount', { count: phones.length })}</p>
          <p className="hint">
            {t('wizard.review.estimate', {
              duration: formatDuration(t, estimate),
              min: formatSeconds(settings.delayMinMs, i18n.language),
              max: formatSeconds(settings.delayMaxMs, i18n.language),
            })}
          </p>
          {settings.dailyLimit > 0 && (
            <p className="hint">
              {t('wizard.review.dailyLimit', { limit: settings.dailyLimit, used: settings.sentLast24h })}
            </p>
          )}

          <h3 className="section-title">{t('wizard.review.message')}</h3>
          <p className="hint">
            {t(`wizard.messageTypes.${messageKind}`)}
            {messageKind !== 'text' && message.trim() ? ` · ${t(`wizard.order.${textPosition}`)}` : ''}
          </p>
          {mediaFiles.length > 0 ? <div className="media-attach-list">{attachedFiles(false)}</div> : null}
          {message.trim() ? (
            <pre className="message-preview">{message}</pre>
          ) : (
            <p className="hint">{t('wizard.review.captionOnly')}</p>
          )}

          <div className="campaign-notice">
            <AlertTriangle size={18} aria-hidden="true" />
            <span>{t('wizard.review.warning')}</span>
          </div>

          <div className="step-actions">
            <button type="button" className="btn-secondary" onClick={() => setStep(2)} disabled={starting}>
              <ChevronLeft size={16} aria-hidden="true" /> {t('common.back')}
            </button>
            <button type="button" className="btn-primary" disabled={starting} onClick={() => void startCampaign()}>
              {starting ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : null}
              {starting ? t('wizard.actions.starting') : t('wizard.actions.start')}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
