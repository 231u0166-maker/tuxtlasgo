import { useRef, useState } from 'react';
import { Map, type MapRef } from "@vis.gl/react-maplibre";
import 'maplibre-gl/dist/maplibre-gl.css';
import { Loader2, MapPin, Navigation } from 'lucide-react';
import { obtenerUbicacionGPS } from '../lib/routing';
import { ESTILO_SATELITE, ZOOM_SATELITE_MAX } from './MapScreen';
import { number } from 'motion/react';

type Coord = [number, number]; // lat , lng 

const CENTRO_TUXTLAS: Coord = [18.45, - 95.18];

interface Props {
    ubicacion: Coord | null;
    // Debe lanzar un Error si no se pudo guardar 
    onGuardar: (nueva: Coord) => Promise<void>;
}

export default function MiniMapaUbicacion({ ubicacion, onGuardar }: Props) {

    //-1. Estados - 
    const [editando, setEditando] = useState(false);
    const [nueva, setNueva] = useState<Coord | null>(null);
    const [guardando, setGuardando] = useState(false);
    const [buscando, setBuscando] = useState(false);
    const [error, setError] = useState('');
    const mapaRef = useRef<MapRef>(null);


    // - 2. Funciones 
    function cancelar() {
        setEditando(false);
        setNueva(null);
        setError('');
    }

    async function usarMiUbicacion() {
        setBuscando(true);
        setError('');
        const gps = await obtenerUbicacionGPS();
        setBuscando(false);
        if (!gps) return setError('No pudimos ubicarte. Mueve el mapa a mano.');
        setNueva(gps.coord);
        mapaRef.current?.flyTo({ center: [gps.coord[1], gps.coord[0]], zoom: 10 });

    }

    async function guardar() {
        if (!nueva) return;
        setGuardando(true);
        setError('');
        try {
            await onGuardar(nueva);
            cancelar();
        } catch (e) {
            setError(e instanceof Error ? e.message : 'No se pudo guardar.');
        } finally {
            setGuardando(false);
        }
    }

    const centro = ubicacion ?? CENTRO_TUXTLAS;


    //-.3 Desing
    return (

        <div className='space-y-3'>
            <div className={`relative rounded-2xl overflow-hidden border-2 border-jungle-100 ${editando ? 'h-[360px]' : 'h-40'}`}>

                <Map
                    //La key vuelve a crear el mapa al editar, cancelar o guardar
                    key={`${editando}-${centro.join(',')}`}
                    ref={mapaRef}
                    initialViewState={{ latitude: centro[0], longitude: centro[1], zoom: ubicacion ? 16 : 11 }}
                    maxZoom={ZOOM_SATELITE_MAX}
                    mapStyle={ESTILO_SATELITE as any}
                    interactive={editando}
                    style={{ width: '100%', height: '100%' }}
                    onMoveEnd={(e) => {
                        if (!editando || !e.originalEvent) return;
                        setNueva([e.viewState.latitude, e.viewState.longitude]);
                    }}
                />
                {(ubicacion || editando) && (
                    <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-full">
                        <MapPin size={40} className="text-red-600 drop-shadow-lg" fill="currentColor" stroke="white" strokeWidth={1.5} />
                    </div>
                )}

                {editando && (
                    <button type="button" onClick={usarMiUbicacion} disabled={buscando}
                        className="absolute bottom-3 left-3 h-11 px-4 rounded-full bg-white shadow-lg text-jungle-800 text-sm font-bold flex items-center gap-2 disabled:opacity-70">
                        {buscando ? <Loader2 size={16} className="animate-spin" /> : <Navigation size={16} />}
                        Usar mi ubicación
                    </button>
                )}
            </div>

            {error && <p className="text-sm text-red-700 bg-red-50 rounded-lg px-3 py-2">{error}</p>}

            {editando ? (
                <>
                    <p className="text-xs text-jungle-600">Mueve el mapa hasta que el pin quede en la puerta de tu negocio.</p>
                    <div className="flex gap-2">
                        <button type="button" onClick={cancelar} disabled={guardando}
                            className="flex-1 min-h-[44px] rounded-xl border-2 border-jungle-100 text-jungle-800 text-sm font-semibold">
                            Cancelar
                        </button>
                        <button type="button" onClick={guardar} disabled={!nueva || guardando}
                            className="flex-1 min-h-[44px] rounded-xl bg-jungle-700 text-white text-sm font-semibold disabled:opacity-50">
                            {guardando ? 'Guardando…' : 'Guardar ubicación'}
                        </button>
                    </div>
                </>
            ) : (

                <button type="button" onClick={() => setEditando(true)}
                    className="w-full min-h-[44px] rounded-xl border-2 border-jungle-200 text-jungle-800 text-sm font-semibold">
                    Cambiar ubicación
                </button>
            )}
        </div>
    );


}