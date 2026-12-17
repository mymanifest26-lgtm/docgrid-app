import React, { useEffect, useState } from 'react';
import { Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { auth } from './firebase';
import type { UserProfile } from './types';

interface AdminBillingPanelProps {
  onStatusMessage: (type: 'success' | 'error', text: string) => void;
}

export function AdminBillingPanel({ onStatusMessage }: AdminBillingPanelProps) {
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [grantingKey, setGrantingKey] = useState<string | null>(null);

  async function fetchUsers(queryText = search) {
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    setLoading(true);
    try {
      const token = await currentUser.getIdToken();
      const qs = queryText.trim() ? `?q=${encodeURIComponent(queryText.trim())}` : '';
      const res = await fetch(`/api/admin/users${qs}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Unable to load users.');
      setUsers(data.users || []);
    } catch (err) {
      onStatusMessage('error', err instanceof Error ? err.message : 'Failed to load user list.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchUsers('');
  }, []);

  async function handleGrant(
    target: UserProfile,
    planKey: 'starter' | 'pro' | 'business',
    creditsToAdd: number
  ) {
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    const key = `${target.uid}-${planKey}`;
    setGrantingKey(key);
    try {
      const token = await currentUser.getIdToken();
      const res = await fetch('/api/admin/grant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          targetUid: target.uid,
          planKey,
          creditsToAdd
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not grant credits.');
      setUsers((prev) =>
        prev.map((u) => (u.uid === target.uid ? (data.profile as UserProfile) : u))
      );
      onStatusMessage(
        'success',
        `Added +${creditsToAdd} credits (${planKey.toUpperCase()}) to ${target.email}.`
      );
    } catch (err) {
      onStatusMessage('error', err instanceof Error ? err.message : 'Grant failed.');
    } finally {
      setGrantingKey(null);
    }
  }

  return (
    <section className="section-block" aria-label="Admin billing fulfillment">
      <div className="section-header">
        <h2>Admin Billing Fulfillment</h2>
        <p>Match Stripe receipt emails below to activate plans and grant credits in 1 click.</p>
      </div>

      <div className="panel-box">
        <div
          style={{
            display: 'flex',
            gap: 10,
            flexWrap: 'wrap',
            alignItems: 'center',
            marginBottom: 14
          }}
        >
          <input
            type="text"
            className="text-input"
            style={{ flex: 1, minWidth: 220 }}
            placeholder="Search customer email or UID..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') fetchUsers(search);
            }}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => fetchUsers(search)}
          >
            {loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
            Refresh
          </button>
        </div>

        {users.length === 0 ? (
          <p style={{ fontSize: '0.86rem', color: 'var(--ink-muted)' }}>
            No signed-in customer accounts found yet.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="audit-table">
              <thead>
                <tr>
                  <th>Customer Email</th>
                  <th>Plan</th>
                  <th>Credits</th>
                  <th>1-Click Stripe Fulfillment</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.uid}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{u.email || u.uid}</div>
                      <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.72rem', color: 'var(--ink-muted)' }}>
                        {u.uid}
                      </div>
                    </td>
                    <td>
                      <span className="status-badge ok" style={{ textTransform: 'uppercase' }}>
                        <ShieldCheck size={12} />
                        {u.plan}
                      </span>
                    </td>
                    <td style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{u.credits}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={grantingKey !== null}
                          onClick={() => handleGrant(u, 'starter', 30)}
                        >
                          {grantingKey === `${u.uid}-starter` ? 'Saving...' : '+30 Starter'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={grantingKey !== null}
                          onClick={() => handleGrant(u, 'pro', 100)}
                        >
                          {grantingKey === `${u.uid}-pro` ? 'Saving...' : '+100 Pro'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-dark btn-sm"
                          disabled={grantingKey !== null}
                          onClick={() => handleGrant(u, 'business', 350)}
                        >
                          {grantingKey === `${u.uid}-business` ? 'Saving...' : '+350 Business'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
