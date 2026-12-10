// @vitest-environment jsdom
/**
 * The `releaseFlags` namespace is registered on first use by `useReleaseFlagsT`
 * (not at i18n start-up), so its bundles stay out of the initial Studio chunk.
 * These tests pin that the lazy registration still serves every locale.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { RELEASE_FLAGS_NS, useReleaseFlagsT } from '../release-flags-i18n';

function Probe() {
  const t = useReleaseFlagsT();
  return <p>{t('loading')}</p>;
}

async function instance(lng: string) {
  const i18n = i18next.createInstance();
  await i18n.use(initReactI18next).init({ lng, fallbackLng: 'en', resources: {}, interpolation: { escapeValue: false } });
  return i18n;
}

afterEach(cleanup);

describe('useReleaseFlagsT lazy namespace registration', () => {
  it('registers the bundles for every shipped locale on first use', async () => {
    const i18n = await instance('en');
    expect(i18n.hasResourceBundle('en', RELEASE_FLAGS_NS)).toBe(false);
    render(
      <I18nextProvider i18n={i18n}>
        <Probe />
      </I18nextProvider>,
    );
    expect(i18n.hasResourceBundle('en', RELEASE_FLAGS_NS)).toBe(true);
    expect(i18n.hasResourceBundle('vi', RELEASE_FLAGS_NS)).toBe(true);
  });

  it('renders the active language, not the English fallback', async () => {
    const i18n = await instance('vi');
    render(
      <I18nextProvider i18n={i18n}>
        <Probe />
      </I18nextProvider>,
    );
    expect(screen.getByText('Đang tải release flag…')).toBeTruthy();
  });
});
