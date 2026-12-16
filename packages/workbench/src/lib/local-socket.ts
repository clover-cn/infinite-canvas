// 本地服务推送通道。WebSocket 不占浏览器对同一地址的 6 个普通连接，多开页面时不会堵住其他请求。
// 断开后 3 秒重连，与原 EventSource 的默认重连间隔一致。
export function openLocalSocket(path: string, onMessage: (type: string, data: any) => void, onClose: () => void,
    onOpen?: (send: (data: unknown) => void) => void) {
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let closed = false;
    const message = (raw: string) => {
        const message = JSON.parse(raw) as { type: string; data: unknown };
        onMessage(message.type, message.data);
    };
    const disconnected = () => {
        if (closed) return;
        onClose();
        timer = setTimeout(connect, 3000);
    };
    const connect = () => {
        socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${path}`);
        const connection = socket;
        if (onOpen) socket.onopen = () => onOpen(data => {
            if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(data));
        });
        socket.onmessage = (event) => message(event.data);
        socket.onclose = disconnected;
    };
    connect();
    return () => {
        closed = true;
        clearTimeout(timer);
        socket?.close();
    };
}
