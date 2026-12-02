'use client';

import { Anchor } from 'lucide-react';
import { api } from '../../lib/api';

export default function LoginPage() {
  return <main className="min-h-screen flex items-center justify-center bg-slate-950 px-4">
    <section className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/70 p-8 text-center shadow-xl">
      <Anchor className="mx-auto mb-4 h-10 w-10 text-blue-400" />
      <h1 className="text-2xl font-bold text-white">Sign in to Shipyard</h1>
      <p className="mt-2 mb-7 text-sm text-slate-400">Connect your GitHub account to manage your deployments.</p>
      <a href={api.getLoginUrl()} className="inline-flex w-full justify-center rounded-xl bg-white px-4 py-3 font-semibold text-slate-900 hover:bg-slate-200">Continue with GitHub</a>
    </section>
  </main>;
}
