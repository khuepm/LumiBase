import Link from 'next/link';
import { Portal } from './portal';

export const metadata = {
  title: 'Account — LumiBase Next.js Blog',
};

// Signup, sign-in by magic link, account and tier switch, all rendered by the
// Portal widget. This page is also the magic-link landing URL: the widget
// reads `?lumi_member_token=…`, strips it from the address bar and redeems it.
export default function AccountPage() {
  const configured = Boolean(
    process.env.NEXT_PUBLIC_LUMIBASE_URL && process.env.NEXT_PUBLIC_LUMIBASE_SITE_ID,
  );

  return (
    <main style={styles.main}>
      <Link href="/" style={styles.back}>
        ← Back to posts
      </Link>
      <h1 style={styles.title}>Your account</h1>
      <p style={styles.lead}>
        Subscribe with your email, or sign in to manage newsletters and your membership tier.
      </p>
      {configured ? (
        <Portal />
      ) : (
        <p style={styles.hint}>
          Set <code>NEXT_PUBLIC_LUMIBASE_URL</code> and <code>NEXT_PUBLIC_LUMIBASE_SITE_ID</code> in{' '}
          <code>.env.local</code>, and enable the member Portal in LumiBase Studio, to show the
          signup form here.
        </p>
      )}
    </main>
  );
}

const styles = {
  main: {
    maxWidth: '560px',
    margin: '0 auto',
    padding: '40px 20px',
    fontFamily: 'Inter, system-ui, sans-serif',
    color: '#333',
    minHeight: '100vh',
  },
  back: {
    display: 'inline-block',
    marginBottom: '24px',
    fontSize: '0.95rem',
    fontWeight: 600,
    color: '#0070f3',
    textDecoration: 'none',
  },
  title: {
    fontSize: '2rem',
    fontWeight: 800,
    color: '#111',
    letterSpacing: '-0.025em',
    margin: '0 0 10px 0',
  },
  lead: {
    fontSize: '1.05rem',
    color: '#666',
    lineHeight: 1.6,
    margin: '0 0 28px 0',
  },
  hint: {
    border: '1px solid #eaeaea',
    borderRadius: '12px',
    padding: '20px',
    color: '#666',
    lineHeight: 1.6,
  },
};
