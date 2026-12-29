#include "policy.h"
// Narrow C++/WinRT adapter. Hold all WinRT and GPU ownership within one
// capture. A free-threaded frame pool requires no window or message pump.
#include "win.h"
#include <d3d11.h>
#include <dwmapi.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Graphics.DirectX.h>

using namespace winrt;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;

static bool transfer(HWND hwnd, const CuWindow *w, CuFrame *f, ID3D11Device *device,
                     ID3D11DeviceContext *context, const Direct3D11CaptureFrame &frame) {
    auto size = frame.ContentSize();
    int width = size.Width, height = size.Height;
    if (width <= 0 || height <= 0 || width > f->width || height > f->height) return false;
    int x = 0, y = 0;
    if (width != f->width || height != f->height) {
        RECT visible{};
        if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &visible, sizeof(visible))))
            return false;
        CuRect bounds{};
        bounds.x = visible.left;
        bounds.y = visible.top;
        bounds.width = visible.right - visible.left;
        bounds.height = visible.bottom - visible.top;
        CuPoint offset{};
        if (!cu_wgc_offset(w->frame, bounds, width, height, &offset)) return false;
        x = offset.x;
        y = offset.y;
        memset(f->pixels, 0, static_cast<size_t>(f->width) * f->height * 4);
    }
    auto interop =
        frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
    com_ptr<ID3D11Texture2D> texture;
    check_hresult(interop->GetInterface(__uuidof(ID3D11Texture2D), texture.put_void()));
    D3D11_TEXTURE2D_DESC desc{};
    texture->GetDesc(&desc);
    if (desc.Width < static_cast<UINT>(width) || desc.Height < static_cast<UINT>(height)) return false;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.BindFlags = desc.MiscFlags = 0;
    com_ptr<ID3D11Texture2D> staging;
    check_hresult(device->CreateTexture2D(&desc, nullptr, staging.put()));
    context->CopyResource(staging.get(), texture.get());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
    for (int j = 0; j < height; j++) {
        auto src = static_cast<uint8_t *>(mapped.pData) + static_cast<size_t>(j) * mapped.RowPitch;
        auto dst = f->pixels + 4 * (static_cast<size_t>(j + y) * f->width + x);
        memcpy(dst, src, static_cast<size_t>(width) * 4);
    }
    context->Unmap(staging.get(), 0);
    return true;
}

bool cu_wgc(HWND hwnd, const CuWindow *w, CuFrame *f, uint64_t token) {
    HRESULT initialized = RoInitialize(RO_INIT_MULTITHREADED);
    if (FAILED(initialized)) return false;
    struct Cleanup {
        ~Cleanup() { RoUninitialize(); }
    } cleanup;
    try {
        if (!GraphicsCaptureSession::IsSupported()) return false;
        com_ptr<ID3D11Device> device;
        com_ptr<ID3D11DeviceContext> context;
        check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
                                        D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
                                        device.put(), nullptr, context.put()));
        auto dxgi = device.as<IDXGIDevice>();
        com_ptr<::IInspectable> inspectable;
        check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(), inspectable.put()));
        auto runtime = inspectable.as<IDirect3DDevice>();
        auto factory = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        check_hresult(factory->CreateForWindow(hwnd, guid_of<GraphicsCaptureItem>(), put_abi(item)));
        auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            runtime, DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, item.Size());
        auto session = pool.CreateCaptureSession(item);
        try {
            session.IsCursorCaptureEnabled(false);
        } catch (const hresult_error &) {
        }
        session.StartCapture();
        bool copied = false;
        auto deadline = GetTickCount64() + 3000;
        while (!pc_cu_cancelled(token) && GetTickCount64() < deadline) {
            auto frame = pool.TryGetNextFrame();
            if (frame) {
                copied = transfer(hwnd, w, f, device.get(), context.get(), frame);
                frame.Close();
                break;
            }
            Sleep(5);
        }
        session.Close();
        pool.Close();
        return copied;
    } catch (const hresult_error &) {
        return false;
    }
}
