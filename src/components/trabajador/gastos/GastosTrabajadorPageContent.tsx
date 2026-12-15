"use client";

import { obtenerToken } from "@/lib/offline/token";
import { aplicarAGastos } from "@/lib/offline/overlay";
import { useOperacionesEnVivo } from "@/lib/offline/usar";
import { useState, useEffect, useRef, useMemo } from "react";
import { collection, query, where, orderBy, onSnapshot } from "firebase/firestore";
import { useAuth } from "@/context/AuthContext";
import { useTrabajadorCajaDia } from "@/context/TrabajadorCajaDiaContext";
import { db } from "@/lib/firebase";
import { createGasto, type GastoItem } from "@/lib/empresa-api";
import {
  sanitizeMontoDecimalCOP,
  formatMontoDecimalCOPDisplay,
  interiorDecimalCOPToNumber,
} from "@/lib/monto-input-es";
import { uploadImage, IMAGE_ACCEPT, getImageAccept } from "@/lib/storage";
import { captureVideoFrameAsJpeg } from "@/lib/image-utils";
import {
  fechaDiaColombiaHoy,
  formatoFechaGastoColombia,
} from "@/lib/colombia-day-bounds";
import { filtrarGastosPorPeriodo, type GastosPeriodoVista } from "@/lib/gastos-periodo-filter";
import { GastosPeriodoFilter, mensajeGastosVaciosPeriodo } from "@/components/GastosPeriodoFilter";
import dynamic from "next/dynamic";

const ModalConfirmar = dynamic(
  () => import("@/components/trabajador/ModalConfirmar").then((m) => ({ default: m.ModalConfirmar })),
  { ssr: false }
);

const TIPOS = [
  { value: "transporte", label: "Transporte", icon: "transporte" },
  { value: "alimentacion", label: "Alimentación", icon: "alimentacion" },
  { value: "otro", label: "Otro", icon: "otro" },
] as const;

type TipoGasto = (typeof TIPOS)[number]["value"];

type PendingGastoData = {
  monto: number;
  tipo: TipoGasto;
  motivo: string;
  conEvidencia: boolean;
};

function TransporteIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2" />
      <path d="M15 18h2" />
      <path d="M19 18h2v-3.65a1 1 0 0 0-.22-.624L17 9h-5" />
      <circle cx="7" cy="18" r="2" />
      <circle cx="17" cy="18" r="2" />
    </svg>
  );
}
function AlimentacionIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2" />
      <path d="M7 2v20" />
      <path d="M21 15V2v0a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7" />
    </svg>
  );
}
function OtroIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </svg>
  );
}
function TipoIcon({ name }: { name: string }) {
  if (name === "transporte") return <TransporteIcon />;
  if (name === "alimentacion") return <AlimentacionIcon />;
  return <OtroIcon />;
}

function UploadIcon() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

function CameraIcon() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
      <circle cx="12" cy="13" r="4" />
    </svg>
  );
}

/** Formato de moneda: decimales solo si hay céntimos no cero */
function formatMoneda(value: number): string {
  const hasDecimals = Math.round(value * 100) % 100 !== 0;
  return `$ ${value.toLocaleString("es-CO", {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

function tipoLabel(value: string): string {
  return TIPOS.find((t) => t.value === value)?.label ?? value;
}

function PlusIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

export default function GastosTrabajadorPageContent() {
  const { user, profile } = useAuth();
  const { refresh: refreshCajaDia } = useTrabajadorCajaDia();
  const [gastosServidor, setGastos] = useState<GastoItem[]>([]);
  const operaciones = useOperacionesEnVivo();
  const gastos = useMemo(
    () => aplicarAGastos(gastosServidor, operaciones, (g) => g),
    [gastosServidor, operaciones]
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [motivo, setMotivo] = useState("");
  const [monto, setMonto] = useState("");
  const [tipo, setTipo] = useState<"transporte" | "alimentacion" | "otro">("otro");
  const [evidenciaFile, setEvidenciaFile] = useState<File | null>(null);
  const [evidenciaPreview, setEvidenciaPreview] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [showModalGasto, setShowModalGasto] = useState(false);
  const [pendingGastoData, setPendingGastoData] = useState<PendingGastoData | null>(null);
  const [confirmarGastoMarcado, setConfirmarGastoMarcado] = useState(false);
  const [motivoOverlay, setMotivoOverlay] = useState<string | null>(null);
  const [periodoVista, setPeriodoVista] = useState<GastosPeriodoVista>("hoy");
  const [searchQuery, setSearchQuery] = useState("");
  const [showCamera, setShowCamera] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const gastosPorPeriodo = useMemo(
    () => filtrarGastosPorPeriodo(gastos, periodoVista),
    [gastos, periodoVista]
  );

  const searchLower = searchQuery.trim().toLowerCase();
  const gastosFiltrados = searchLower
    ? gastosPorPeriodo.filter((g) => {
        const motivo = (g.descripcion ?? "").toLowerCase();
        const tipo = (g.tipo ?? "").toLowerCase();
        const montoStr = (g.monto ?? 0).toFixed(2);
        const fechaStr = formatoFechaGastoColombia(g.fecha ?? null).replace("—", "").trim().toLowerCase();
        return (
          motivo.includes(searchLower) ||
          tipo.includes(searchLower) ||
          montoStr.includes(searchLower) ||
          fechaStr.includes(searchLower)
        );
      })
    : gastosPorPeriodo;

  const gastosOrdenados = [...gastosFiltrados].sort((a, b) => {
    const timeA = new Date(a.fecha ?? 0).getTime();
    const timeB = new Date(b.fecha ?? 0).getTime();
    return timeB - timeA;
  });

  useEffect(() => {
    if (!db || !user || profile?.role !== "trabajador") return;
    const empresaId = profile.empresaId?.trim();
    if (!empresaId) return;

    setLoading(true);

    const q = query(
      collection(db, "empresas", empresaId, "gastosEmpleado"),
      where("empleadoId", "==", user.uid),
      orderBy("fecha", "desc")
    );

    const unsub = onSnapshot(
      q,
      (snap) => {
        const list: GastoItem[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            descripcion: String(data.descripcion ?? ""),
            monto: typeof data.monto === "number" ? data.monto : 0,
            fecha: data.fecha?.toDate?.()?.toISOString?.() ?? null,
            tipo: String(data.tipo ?? "otro"),
            creadoPor: String(data.creadoPor ?? ""),
            creadoPorNombre: String(data.creadoPorNombre ?? ""),
            rol: "empleado",
            rutaId: String(data.rutaId ?? ""),
            adminId: String(data.adminId ?? ""),
            empleadoId: String(data.empleadoId ?? ""),
            evidencia: String(data.evidencia ?? ""),
            alcance: String(data.alcance ?? "empleado"),
          };
        });
        setGastos(list);
        setLoading(false);
      },
      (err) => {
        console.warn("[GastosTrabajador] onSnapshot:", err);
        setError("Error al cargar gastos");
        setLoading(false);
      }
    );

    return unsub;
  }, [user?.uid, profile?.role, profile?.empresaId]);

  useEffect(() => {
    if (!showCamera) return;
    setCameraError(null);
    const video = videoRef.current;
    if (!video) return;
    const constraints: MediaStreamConstraints = { video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } } };
    navigator.mediaDevices.getUserMedia(constraints).then((stream) => {
      streamRef.current = stream;
      video.srcObject = stream;
    }).catch((err) => {
      setCameraError(err?.message || "No se pudo acceder a la cámara");
    });
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      if (video) video.srcObject = null;
    };
  }, [showCamera]);

  const setFileFromInput = (file: File | null) => {
    if (evidenciaPreview) URL.revokeObjectURL(evidenciaPreview);
    setEvidenciaFile(file);
    setEvidenciaPreview(file ? URL.createObjectURL(file) : null);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setFileFromInput(file);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.currentTarget.classList.remove("gastos-upload-dragover");
    const file = e.dataTransfer.files?.[0];
    if (!file || !file.type.startsWith("image/")) return;
    setFileFromInput(file);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    e.currentTarget.classList.add("gastos-upload-dragover");
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.currentTarget.classList.remove("gastos-upload-dragover");
  };

  const handleCapturePhoto = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    void captureVideoFrameAsJpeg(video, "evidencia")
      .then((file) => {
        setFileFromInput(file);
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        if (video) video.srcObject = null;
        setShowCamera(false);
      })
      .catch(() => setError("No se pudo capturar la imagen"));
  };

  const handleCloseCamera = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setShowCamera(false);
    setCameraError(null);
  };

  const handleRevisarGasto = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !profile) return;
    const montoNum = interiorDecimalCOPToNumber(monto);
    if (isNaN(montoNum) || montoNum <= 0) {
      setError("El monto debe ser mayor a 0");
      return;
    }
    const motivoTrim = motivo.trim();
    if (!motivoTrim) {
      setError("El motivo es obligatorio");
      return;
    }
    setError(null);
    setConfirmarGastoMarcado(false);
    setPendingGastoData({
      monto: montoNum,
      tipo,
      motivo: motivoTrim,
      conEvidencia: !!evidenciaFile,
    });
    setShowModalGasto(true);
  };

  const handleEjecutarGasto = async (data: PendingGastoData) => {
    if (!user || !profile) return;
    setError(null);
    setCreating(true);
    try {
      let evidenciaUrl = "";
      if (evidenciaFile) {
        evidenciaUrl = await uploadImage(evidenciaFile, {
          folder: "gastos",
          ownerId: profile.uid,
          filename: "auto",
          acceptTypes: IMAGE_ACCEPT,
          maxSizeMB: 2,
        });
      }
      const token = await obtenerToken(user);
      await createGasto(token, {
        descripcion: data.motivo,
        monto: data.monto,
        fecha: fechaDiaColombiaHoy(),
        tipo: data.tipo,
        evidencia: evidenciaUrl || undefined,
        creadoPorNombre: user?.displayName ?? undefined,
      });
      setMotivo("");
      setMonto("");
      setTipo("otro");
      setEvidenciaFile(null);
      setEvidenciaPreview(null);
      setPendingGastoData(null);
      setShowModalGasto(false);
      setConfirmarGastoMarcado(false);
      setShowForm(false);
      void refreshCajaDia();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error al registrar gasto");
    } finally {
      setCreating(false);
    }
  };

  if (!profile || profile.role !== "trabajador") return null;

  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>Gastos operativos</h2>

      {showForm && (
        <div className="card gastos-form-card" style={{ marginBottom: "1rem" }}>
          <div className="card-header-row gastos-card-header">
            <h3 style={{ marginTop: 0 }}>Registrar gasto</h3>
            <button
              type="button"
              className="btn btn-secondary gastos-form-close-btn"
              onClick={() => setShowForm(false)}
              aria-label="Cerrar formulario"
              title="Cerrar"
            >
              <CloseIcon />
            </button>
          </div>
          <form onSubmit={handleRevisarGasto} className="gastos-form" noValidate>
            <div className="form-group">
              <label htmlFor="gastos-t-monto">Monto <span className="form-required" aria-hidden>*</span></label>
              <input id="gastos-t-monto" type="text" inputMode="decimal" value={monto ? formatMontoDecimalCOPDisplay(monto) : ""} onChange={(e) => setMonto(sanitizeMontoDecimalCOP(e.target.value))} required placeholder="Ej: 15000" aria-required="true" aria-invalid={error ? true : undefined} />
            </div>

            <div className="form-group">
              <span className="gastos-tipo-label">Tipo de gasto <span className="form-required" aria-hidden>*</span></span>
              <div className="gastos-tipo-buttons" role="group" aria-label="Tipo de gasto">
                {TIPOS.map((t) => (
                  <button
                    key={t.value}
                    type="button"
                    className={`gastos-tipo-btn ${tipo === t.value ? "gastos-tipo-btn-active" : ""}`}
                    onClick={() => setTipo(t.value)}
                    aria-pressed={tipo === t.value}
                    aria-label={t.label}
                  >
                    <TipoIcon name={t.icon} />
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="form-group">
              <label htmlFor="gastos-t-motivo">Motivo <span className="form-required" aria-hidden>*</span></label>
              <input id="gastos-t-motivo" type="text" value={motivo} onChange={(e) => setMotivo(e.target.value)} required placeholder="Descripción del gasto (ej. factura de combustible)" aria-required="true" />
            </div>

            <div className="form-group">
              <label id="gastos-t-evidencia-label">Evidencia</label>
              {evidenciaPreview ? (
                <div className="gastos-evidencia-preview-wrap">
                  <div className="gastos-upload-preview">
                    <img src={evidenciaPreview} alt="Vista previa evidencia" />
                    <button
                      type="button"
                      className="gastos-upload-remove"
                      onClick={() => { setFileFromInput(null); fileInputRef.current && (fileInputRef.current.value = ""); }}
                      aria-label="Quitar imagen"
                    >
                      <CloseIcon />
                    </button>
                  </div>
                </div>
              ) : (
                <div className="gastos-evidencia-options">
                  <input
                    id="gastos-t-evidencia"
                    ref={fileInputRef}
                    type="file"
                    accept={getImageAccept()}
                    onChange={handleFileChange}
                    className="gastos-form-file-hidden"
                    aria-describedby="gastos-t-evidencia-hint"
                  />
                  <button
                    type="button"
                    className="gastos-evidencia-btn"
                    onClick={() => fileInputRef.current?.click()}
                    onDrop={handleDrop}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    aria-labelledby="gastos-t-evidencia-label"
                    aria-describedby="gastos-t-evidencia-hint"
                  >
                    <UploadIcon />
                    <span>Subir foto</span>
                  </button>
                  <button
                    type="button"
                    className="gastos-evidencia-btn"
                    onClick={() => setShowCamera(true)}
                    aria-label="Tomar foto con la cámara"
                  >
                    <CameraIcon />
                    <span>Tomar foto</span>
                  </button>
                </div>
              )}
              <span id="gastos-t-evidencia-hint" className="gastos-upload-hint-inline">PNG o JPG — máx. 2 MB</span>
            </div>

            {showCamera && (
              <div className="gastos-camera-overlay" role="dialog" aria-modal="true" aria-label="Tomar foto">
                <div className="gastos-camera-backdrop" onClick={handleCloseCamera} aria-hidden />
                <div className="gastos-camera-box">
                  <div className="gastos-camera-header">
                    <h4 className="gastos-camera-title">Tomar foto</h4>
                    <button type="button" className="gastos-camera-close" onClick={handleCloseCamera} aria-label="Cerrar cámara">
                      <CloseIcon />
                    </button>
                  </div>
                  {cameraError ? (
                    <p className="gastos-camera-error">{cameraError}</p>
                  ) : (
                    <video ref={videoRef} autoPlay playsInline muted className="gastos-camera-video" />
                  )}
                  <div className="gastos-camera-actions">
                    <button type="button" className="btn btn-secondary" onClick={handleCloseCamera}>
                      Cancelar
                    </button>
                    <button type="button" className="btn btn-primary" onClick={handleCapturePhoto} disabled={!!cameraError}>
                      Capturar
                    </button>
                  </div>
                </div>
              </div>
            )}

            {error && <p className="error-msg" role="alert">{error}</p>}
            <p className="form-required-hint" aria-hidden>* Campos requeridos</p>
            <div className="gastos-form-actions">
              <button type="submit" className="btn btn-primary" disabled={creating || showModalGasto} aria-busy={creating}>
                Registrar gasto
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setShowForm(false)} aria-label="Cancelar y cerrar formulario">
                Cancelar
              </button>
            </div>
          </form>
        </div>
      )}

      {!showForm && error && <p className="error-msg">{error}</p>}

      {!showForm && (
      <div className="card">
        <div className="card-header-row gastos-card-header">
          <h3 style={{ marginTop: 0 }}>Historial de gastos</h3>
          <div className="gastos-header-actions">
            <button
              type="button"
              className="btn btn-primary gastos-btn-nuevo"
              onClick={() => setShowForm((v) => !v)}
              aria-label={showForm ? "Cerrar formulario" : "Nuevo gasto"}
              title={showForm ? "Cerrar" : "Nuevo gasto"}
            >
              {showForm ? <CloseIcon /> : <PlusIcon />}
            </button>
          </div>
        </div>
        {loading ? <p className="gastos-loading-msg">Cargando...</p> : gastos.length === 0 ? (
          <p className="gastos-empty-msg">No hay gastos registrados.</p>
        ) : (
          <>
            <div className="gastos-buscador-wrap">
              <GastosPeriodoFilter value={periodoVista} onChange={setPeriodoVista} />
              <input
                id="gastos-buscador-trabajador"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar por nombre, tipo, monto o fecha..."
                aria-label="Buscar en historial de gastos"
              />
              {searchQuery.trim() && (
                <p className="gastos-resultados-msg">
                  {gastosOrdenados.length} resultado{gastosOrdenados.length !== 1 ? "s" : ""}
                </p>
              )}
            </div>
            {gastosOrdenados.length === 0 ? (
              <p className="gastos-empty-msg">
                {mensajeGastosVaciosPeriodo(periodoVista, !!searchQuery.trim())}
              </p>
            ) : (
            <>
          <div className="table-wrap gastos-table-wrap">
            <table className="gastos-table">
              <thead>
                <tr>
                  <th className="gastos-col-fecha">Fecha</th>
                  <th className="gastos-col-tipo">Tipo</th>
                  <th className="gastos-col-monto">Monto</th>
                  <th className="gastos-col-evidencia">Evidencia</th>
                  <th>Motivo</th>
                </tr>
              </thead>
              <tbody>
                {gastosOrdenados.map((g) => (
                  <tr key={g.id}>
                    <td className="gastos-col-fecha">{formatoFechaGastoColombia(g.fecha ?? null)}</td>
                    <td className="gastos-col-tipo">{tipoLabel(g.tipo ?? "")}</td>
                    <td className="gastos-col-monto">{formatMoneda(g.monto ?? 0)}</td>
                    <td className="gastos-col-evidencia">
                      {g.evidencia ? (
                        <a
                          href={g.evidencia}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="gastos-ver-motivo-btn"
                          aria-label="Ver comprobante del gasto"
                        >
                          Ver comprobante
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {g.descripcion ? (
                        <button
                          type="button"
                          className="gastos-ver-motivo-btn"
                          onClick={() => setMotivoOverlay(g.descripcion)}
                          aria-label="Ver motivo completo del gasto"
                        >
                          Ver motivo
                        </button>
                      ) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
            </>
            )}
          </>
        )}
      </div>
      )}

      {motivoOverlay !== null && (
        <div className="gastos-motivo-overlay" role="dialog" aria-modal="true" aria-label="Motivo del gasto">
          <div className="gastos-motivo-overlay-backdrop" onClick={() => setMotivoOverlay(null)} aria-hidden />
          <div className="gastos-motivo-overlay-box">
            <span className="gastos-motivo-overlay-label">Motivo</span>
            <p className="gastos-motivo-overlay-text">{motivoOverlay}</p>
            <button type="button" className="btn btn-primary" onClick={() => setMotivoOverlay(null)}>
              Cerrar
            </button>
          </div>
        </div>
      )}

      {showModalGasto && pendingGastoData && (
        <ModalConfirmar
          titulo="Confirmar gasto"
          labelConfirmar="Sí, registrar gasto"
          confirmando={creating}
          confirmacionMarcada={confirmarGastoMarcado}
          onConfirmacionMarcadaChange={setConfirmarGastoMarcado}
          labelConfirmacion={
            <>
              Confirmo el gasto de <strong>{formatMoneda(pendingGastoData.monto)}</strong>
            </>
          }
          onCancelar={() => {
            if (creating) return;
            setShowModalGasto(false);
            setPendingGastoData(null);
            setConfirmarGastoMarcado(false);
          }}
          onConfirmar={() => { void handleEjecutarGasto(pendingGastoData); }}
        >
          <p>Revisa los datos antes de registrar:</p>
          <p>
            Tipo: <strong>{tipoLabel(pendingGastoData.tipo)}</strong>
          </p>
          <p>
            Monto: <strong>{formatMoneda(pendingGastoData.monto)}</strong>
          </p>
          <p>
            Motivo: <strong>{pendingGastoData.motivo}</strong>
          </p>
          <p>
            Evidencia: <strong>{pendingGastoData.conEvidencia ? "Con foto adjunta" : "Sin evidencia"}</strong>
          </p>
        </ModalConfirmar>
      )}
    </div>
  );
}
