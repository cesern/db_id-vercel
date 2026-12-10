import React, { useState, useEffect, useRef } from 'react';
import { downloadPNGFromSVG } from '../utils/exportUtils';
import { menuArrows, focusFirstMenuItem } from '../utils/menuKeys';

const ExportMenu = ({ elementRef, imageFilename, onDownloadCSV, onCopyTable, isTable = false, style = {}, subject }) => {
  // Con varias tarjetas en pantalla, el nombre accesible dice de cuál es cada botón
  const label = subject ? `Exportar: ${subject}` : 'Exportar (CSV, copiar o imagen)';
  const [isOpen, setIsOpen] = useState(false);
  const menuRef = useRef(null);
  const triggerRef = useRef(null);
  const listRef = useRef(null);

  // Al cerrarse el menú (opción elegida) el foco no debe quedar suelto en <body>: vuelve al botón
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (wasOpenRef.current && !isOpen && (!document.activeElement || document.activeElement === document.body)) {
      triggerRef.current?.focus({ preventScroll: true });
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  // Escape cierra solo el menú (preventDefault: la pantalla completa no se cierra con él)
  useEffect(() => {
    if (!isOpen) return undefined;
    // El foco entra al menú al abrirlo (las flechas funcionan de inmediato) y vuelve al botón con Escape
    focusFirstMenuItem(listRef.current);
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setIsOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [isOpen]);

  const handleExportCSV = () => {
    setIsOpen(false);
    if (onDownloadCSV) {
      onDownloadCSV();
    }
  };

  const handleExportPNG = () => {
    if (elementRef && elementRef.current) {
      setIsOpen(false);
      setTimeout(() => {
        downloadPNGFromSVG(elementRef.current, imageFilename.replace('.svg', '.png'));
      }, 150);
    }
  };

  const handleCopyTable = () => {
    setIsOpen(false);
    if (onCopyTable) {
      onCopyTable();
    }
  };

  return (
    <div ref={menuRef} style={{ position: 'relative', display: 'inline-block', zIndex: 90, ...style }}>
      <button
        type="button"
        ref={triggerRef}
        onClick={() => setIsOpen(!isOpen)}
        title="Exportar (CSV, copiar o imagen)"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        className="card-icon-btn"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </button>

      {isOpen && (
        <div
          role="menu"
          aria-label={label}
          ref={listRef}
          onKeyDown={menuArrows}
          className="menu-select-pop"
          style={{
          position: 'absolute',
          top: '38px',
          right: 0,
          background: 'var(--bg-card, #ffffff)',
          border: '1px solid var(--border-color, #e2e8f0)',
          borderRadius: '8px',
          boxShadow: '0 4px 12px rgba(0, 0, 0, 0.1), var(--shadow-md, 0 4px 6px -1px rgba(0,0,0,0.05))',
          padding: '4px',
          minWidth: '150px',
          zIndex: 9999
        }}>
          <button
            type="button"
            role="menuitem"
            className="menu-select-item"
            onClick={handleExportCSV}
            style={{
              gap: '8px',
              padding: '8px 12px',
              borderRadius: '6px',
              fontSize: '0.8rem',
              fontWeight: 500,
              color: 'var(--text-primary, #1e293b)'
            }}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="16" y1="13" x2="8" y2="13" />
              <line x1="16" y1="17" x2="8" y2="17" />
              <polyline points="10 9 9 9 8 9" />
            </svg>
            Exportar CSV
          </button>
          
          {onCopyTable && (
            <button
              type="button"
              role="menuitem"
              className="menu-select-item"
              onClick={handleCopyTable}
              style={{
                gap: '8px',
                padding: '8px 12px',
                borderRadius: '6px',
                fontSize: '0.8rem',
                fontWeight: 500,
                color: 'var(--text-primary, #1e293b)'
              }}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              {isTable ? "Copiar tabla" : "Copiar datos"}
            </button>
          )}

          {!isTable && (
            <button
              type="button"
              role="menuitem"
              className="menu-select-item"
              onClick={handleExportPNG}
              style={{
                gap: '8px',
                padding: '8px 12px',
                borderRadius: '6px',
                fontSize: '0.8rem',
                fontWeight: 500,
                color: 'var(--text-primary, #1e293b)'
              }}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
              Exportar PNG
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default ExportMenu;
