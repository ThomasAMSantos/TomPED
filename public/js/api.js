export async function apiRequest(path, options = {}) {
    const config = {
        method: options.method || 'GET',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            ...(options.headers || {})
        }
    };
    if (options.body !== undefined) {
        config.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }

    const res = await fetch(path, config);
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : await res.text();

    if (!res.ok) {
        const message = (data && data.error) ? data.error : `Erro HTTP ${res.status}`;
        const err = new Error(message);
        err.status = res.status;
        err.code = data && data.code;
        err.data = data;
        throw err;
    }

    return data;
}
