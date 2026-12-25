import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children?: ReactNode;
}

interface State {
  errorMessage: string | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { errorMessage: null };

  static getDerivedStateFromError(error: Error): State {
    return { errorMessage: error.message || 'Terjadi kesalahan sinkronisasi cloud.' };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Cloud bridge boundary error:', error, info);
  }

  render(): ReactNode {
    if (!this.state.errorMessage) {
      return this.props.children ?? null;
    }

    return (
      <div
        role="alert"
        style={{
          position: 'fixed',
          bottom: '16px',
          left: '16px',
          zIndex: 9999,
          maxWidth: '420px',
          background: 'var(--err-bg)',
          color: 'var(--err-text)',
          border: '1px solid var(--err-border)',
          borderRadius: 'var(--radius-sm)',
          padding: '12px 14px',
          fontSize: '13px',
          boxShadow: 'var(--shadow-md)',
        }}
      >
        <div style={{ fontWeight: 700, marginBottom: '4px' }}>Sinkronisasi Cloud Membutuhkan Perhatian</div>
        <div style={{ wordBreak: 'break-word', marginBottom: '10px' }}>{this.state.errorMessage}</div>
        <button
          type="button"
          className="btn btn-sm btn-danger"
          onClick={() => this.setState({ errorMessage: null })}
        >
          Tutup
        </button>
      </div>
    );
  }
}

export default function App() {
  return <ErrorBoundary />;
}
