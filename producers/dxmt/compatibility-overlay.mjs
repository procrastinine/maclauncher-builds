import fs from 'node:fs';
import path from 'node:path';

// Direct3D compatibility corrections for DXMT. The defects were identified by Alloy's DXMT
// patches (https://github.com/FlakeIdea/alloy, patches/dxmt-main 0005, 0006, 0007 and 0012, and
// alloy-engine-sources-dxmt-dx12-3.0.1 patch 0122) and by steamac's DXMT patch 0028
// (https://github.com/fxgl/steamac, host/dxmt/patches); this file implements them against the pinned
// DXMT source. The adapted files remain under DXMT's LGPL-2.1 terms.
function edit(root, file, before, after) {
  const full = path.join(root, file), text = fs.readFileSync(full, 'utf8');
  if (text.split(before).length !== 2) throw Error('DXMT compatibility source anchor changed: ' + file);
  fs.writeFileSync(full, text.replace(before, after));
}

// A 10-bit back buffer keeps its own format; the layer that receives the present pass uses
// BGR10A2Unorm, which macOS shows directly instead of compositing every frame.
function tenBitLayer(root) {
  edit(root, 'src/dxmt/dxmt_presenter.cpp', '  layer_props_.pixel_format = Forget_sRGB(format);',
    `  const auto layer_format = Forget_sRGB(format);
  layer_props_.pixel_format = layer_format == WMTPixelFormatRGB10A2Unorm ? WMTPixelFormatBGR10A2Unorm : layer_format;`);
}

const renderPasses = `
  /* ID3D12GraphicsCommandList3 */

  void STDMETHODCALLTYPE
  SetProtectedResourceSession(ID3D12ProtectedResourceSession *session) {
    // No protected session can be created, so only leaving protected mode is valid.
    if (session)
      ERR("SetProtectedResourceSession: protected resource sessions are unsupported");
  }

  /* ID3D12GraphicsCommandList4 */

  // Render pass tier 0: the pass binds its targets, performs CLEAR beginning accesses as clears
  // and RESOLVE ending accesses as resolves when it ends. A resuming pass skips its beginning
  // accesses and a suspending pass its ending accesses.
  void STDMETHODCALLTYPE
  BeginRenderPass(
      UINT target_count, const D3D12_RENDER_PASS_RENDER_TARGET_DESC *targets,
      const D3D12_RENDER_PASS_DEPTH_STENCIL_DESC *depth_stencil, D3D12_RENDER_PASS_FLAGS flags
  ) {
    D3D12_CPU_DESCRIPTOR_HANDLE views[D3D12_SIMULTANEOUS_RENDER_TARGET_COUNT];
    target_count = std::min<UINT>(target_count, D3D12_SIMULTANEOUS_RENDER_TARGET_COUNT);
    for (UINT i = 0; i < target_count; i++)
      views[i] = targets[i].cpuDescriptor;
    OMSetRenderTargets(target_count, views, FALSE, depth_stencil ? &depth_stencil->cpuDescriptor : nullptr);
    if (!(flags & D3D12_RENDER_PASS_FLAG_RESUMING_PASS)) {
      for (UINT i = 0; i < target_count; i++)
        if (targets[i].BeginningAccess.Type == D3D12_RENDER_PASS_BEGINNING_ACCESS_TYPE_CLEAR)
          ClearRenderTargetView(targets[i].cpuDescriptor, targets[i].BeginningAccess.Clear.ClearValue.Color, 0, nullptr);
      if (depth_stencil) {
        UINT clear = 0;
        FLOAT depth = 0.0f;
        UINT8 stencil = 0;
        if (depth_stencil->DepthBeginningAccess.Type == D3D12_RENDER_PASS_BEGINNING_ACCESS_TYPE_CLEAR) {
          clear |= D3D12_CLEAR_FLAG_DEPTH;
          depth = depth_stencil->DepthBeginningAccess.Clear.ClearValue.DepthStencil.Depth;
        }
        if (depth_stencil->StencilBeginningAccess.Type == D3D12_RENDER_PASS_BEGINNING_ACCESS_TYPE_CLEAR) {
          clear |= D3D12_CLEAR_FLAG_STENCIL;
          stencil = depth_stencil->StencilBeginningAccess.Clear.ClearValue.DepthStencil.Stencil;
        }
        if (clear)
          ClearDepthStencilView(depth_stencil->cpuDescriptor, (D3D12_CLEAR_FLAGS)clear, depth, stencil, 0, nullptr);
      }
    }
    // The caller owns the resolve parameters, so EndRenderPass works from a copy.
    pass_resolves_.clear();
    if (!(flags & D3D12_RENDER_PASS_FLAG_SUSPENDING_PASS)) {
      for (UINT i = 0; i < target_count; i++)
        RecordPassResolves(targets[i].EndingAccess);
      if (depth_stencil) {
        RecordPassResolves(depth_stencil->DepthEndingAccess);
        RecordPassResolves(depth_stencil->StencilEndingAccess);
      }
    }
  }

  void STDMETHODCALLTYPE
  EndRenderPass() {
    for (auto &resolve : pass_resolves_) {
      // ResolveSubresourceRegion is unimplemented, so only whole-subresource average resolves run.
      auto desc = resolve.src->GetDesc();
      UINT level = desc.MipLevels ? resolve.src_subresource % desc.MipLevels : 0;
      LONG width = std::max<LONG>(1, LONG(desc.Width >> level)), height = std::max<LONG>(1, LONG(desc.Height >> level));
      const bool whole = !resolve.dst_x && !resolve.dst_y && resolve.rect.left <= 0 && resolve.rect.top <= 0 &&
                         resolve.rect.right >= width && resolve.rect.bottom >= height;
      if (resolve.mode != D3D12_RESOLVE_MODE_AVERAGE || !whole) {
        ERR("EndRenderPass: skipped a partial resolve or resolve mode ", resolve.mode);
        continue;
      }
      ResolveSubresource(resolve.dst, resolve.dst_subresource, resolve.src, resolve.src_subresource, resolve.format);
    }
    pass_resolves_.clear();
  }

  struct PassResolve {
    ID3D12Resource *src, *dst;
    UINT src_subresource, dst_subresource, dst_x, dst_y;
    D3D12_RECT rect;
    DXGI_FORMAT format;
    D3D12_RESOLVE_MODE mode;
  };
  std::vector<PassResolve> pass_resolves_;

  void
  RecordPassResolves(const D3D12_RENDER_PASS_ENDING_ACCESS &access) {
    if (access.Type != D3D12_RENDER_PASS_ENDING_ACCESS_TYPE_RESOLVE)
      return;
    auto &params = access.Resolve;
    for (UINT i = 0; i < params.SubresourceCount; i++) {
      auto &sub = params.pSubresourceParameters[i];
      // Depth and stencil resolved into the same subresource resolve once.
      bool known = false;
      for (auto &resolve : pass_resolves_)
        known |= resolve.src == params.pSrcResource && resolve.dst == params.pDstResource &&
                 resolve.src_subresource == sub.SrcSubresource && resolve.dst_subresource == sub.DstSubresource;
      if (!known)
        pass_resolves_.push_back({params.pSrcResource, params.pDstResource, sub.SrcSubresource, sub.DstSubresource,
                                  sub.DstX, sub.DstY, sub.SrcRect, params.Format, params.ResolveMode});
    }
  }

  // The device offers no meta commands and reports no ray tracing tier, so no valid call reaches these.
  void STDMETHODCALLTYPE
  InitializeMetaCommand(ID3D12MetaCommand *command, const void *data, SIZE_T size) {
    ERR("InitializeMetaCommand: meta commands are unsupported");
  }

  void STDMETHODCALLTYPE
  ExecuteMetaCommand(ID3D12MetaCommand *command, const void *data, SIZE_T size) {
    ERR("ExecuteMetaCommand: meta commands are unsupported");
  }

  void STDMETHODCALLTYPE
  BuildRaytracingAccelerationStructure(
      const D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_DESC *desc, UINT count,
      const D3D12_RAYTRACING_ACCELERATION_STRUCTURE_POSTBUILD_INFO_DESC *postbuild
  ) {
    ERR("BuildRaytracingAccelerationStructure: ray tracing is unsupported");
  }

  void STDMETHODCALLTYPE
  EmitRaytracingAccelerationStructurePostbuildInfo(
      const D3D12_RAYTRACING_ACCELERATION_STRUCTURE_POSTBUILD_INFO_DESC *desc, UINT count,
      const D3D12_GPU_VIRTUAL_ADDRESS *sources
  ) {
    ERR("EmitRaytracingAccelerationStructurePostbuildInfo: ray tracing is unsupported");
  }

  void STDMETHODCALLTYPE
  CopyRaytracingAccelerationStructure(
      D3D12_GPU_VIRTUAL_ADDRESS destination, D3D12_GPU_VIRTUAL_ADDRESS source,
      D3D12_RAYTRACING_ACCELERATION_STRUCTURE_COPY_MODE mode
  ) {
    ERR("CopyRaytracingAccelerationStructure: ray tracing is unsupported");
  }

  void STDMETHODCALLTYPE
  SetPipelineState1(ID3D12StateObject *state) {
    ERR("SetPipelineState1: ray tracing is unsupported");
  }

  void STDMETHODCALLTYPE
  DispatchRays(const D3D12_DISPATCH_RAYS_DESC *desc) {
    ERR("DispatchRays: ray tracing is unsupported");
  }
`;

// The device already answers for ID3D12Device5, which pairs with ID3D12GraphicsCommandList4;
// Unreal Engine 4.27 stops at start when command lists refuse versions 3 and 4.
function commandList4(root) {
  edit(root, 'src/d3d12/d3d12_device.hpp', 'class MTLD3D12GraphicsCommandList : public ID3D12GraphicsCommandList2 {',
    'class MTLD3D12GraphicsCommandList : public ID3D12GraphicsCommandList4 {');
  const list = 'src/d3d12/d3d12_command_list.cpp';
  edit(root, list, '#include "dxmt_occlusion_query.hpp"\n', '#include "dxmt_occlusion_query.hpp"\n#include <algorithm>\n#include <vector>\n');
  edit(root, list, 'riid == __uuidof(ID3D12GraphicsCommandList1) || riid == __uuidof(ID3D12GraphicsCommandList2)) {',
    `riid == __uuidof(ID3D12GraphicsCommandList1) || riid == __uuidof(ID3D12GraphicsCommandList2) ||
        riid == __uuidof(ID3D12GraphicsCommandList3) || riid == __uuidof(ID3D12GraphicsCommandList4)) {`);
  edit(root, list, '};\n\nHRESULT STDMETHODCALLTYPE\nMTLD3D12CommandAllocatorImpl::CreateCommandList(',
    renderPasses + '};\n\nHRESULT STDMETHODCALLTYPE\nMTLD3D12CommandAllocatorImpl::CreateCommandList(');
  edit(root, 'src/d3d12/d3d12_device.cpp', '    case D3D12_FEATURE_D3D12_OPTIONS7: {',
    `    case D3D12_FEATURE_D3D12_OPTIONS5: {
      if (DataSize != sizeof(D3D12_FEATURE_DATA_D3D12_OPTIONS5))
        return E_INVALIDARG;
      auto *out = reinterpret_cast<D3D12_FEATURE_DATA_D3D12_OPTIONS5 *>(pFeatureData);
      out->SRVOnlyTiledResourceTier3 = FALSE;
      out->RenderPassesTier = D3D12_RENDER_PASS_TIER_0;
      out->RaytracingTier = D3D12_RAYTRACING_TIER_NOT_SUPPORTED;
      return S_OK;
    }
    case D3D12_FEATURE_D3D12_OPTIONS7: {`);
}

// Without pipeline libraries the device answers as a driver without them does, and a pipeline's
// cached blob request returns no blob instead of stopping the process.
function pipelineLibraries(root) {
  edit(root, 'src/d3d12/d3d12_device.cpp',
    '  CreatePipelineLibrary(const void *blob, SIZE_T blob_size, REFIID iid, void **lib) {\n    return E_NOTIMPL;',
    '  CreatePipelineLibrary(const void *blob, SIZE_T blob_size, REFIID iid, void **lib) {\n    if (lib)\n      *lib = nullptr;\n    return DXGI_ERROR_UNSUPPORTED;');
  for (const file of ['src/d3d12/d3d12_pipeline_graphics.cpp', 'src/d3d12/d3d12_pipeline_compute.cpp'])
    edit(root, file, '  GetCachedBlob(ID3DBlob **blob) {\n    IMPLEMENT_ME\n    return E_NOTIMPL;',
      '  GetCachedBlob(ID3DBlob **blob) {\n    if (blob)\n      *blob = nullptr;\n    return E_NOTIMPL;');
}

// Queue timestamps count nanoseconds, as DXMT's Direct3D 11 timestamps do, and the calibration
// samples the performance counter for both clocks.
function queueClock(root) {
  const queue = 'src/d3d12/d3d12_command_queue.cpp';
  edit(root, queue, '    // FIXME: stub\n    if (pFrequency)\n      *pFrequency = 1;\n    return S_OK;',
    '    if (!pFrequency)\n      return E_INVALIDARG;\n    *pFrequency = 1000000000ull;\n    return S_OK;');
  edit(root, queue, '  GetClockCalibration(UINT64 *gpu_timestamp, UINT64 *cpu_timestamp) {\n    return E_NOTIMPL;',
    `  GetClockCalibration(UINT64 *gpu_timestamp, UINT64 *cpu_timestamp) {
    if (!gpu_timestamp || !cpu_timestamp)
      return E_INVALIDARG;
    LARGE_INTEGER counter, frequency;
    QueryPerformanceCounter(&counter);
    QueryPerformanceFrequency(&frequency);
    const uint64_t ticks = counter.QuadPart, rate = frequency.QuadPart;
    *cpu_timestamp = ticks;
    *gpu_timestamp = ticks / rate * 1000000000ull + ticks % rate * 1000000000ull / rate;
    return S_OK;`);
}

// Metal copies texture to texture only between view-compatible formats. A copy between a
// block-compressed format and an uncompressed format whose texel has the block's size, or between
// two different compressed formats, goes through a buffer.
function compressedCopies(root) {
  edit(root, 'src/d3d12/d3d12_command_list.cpp',
    '        auto &cmd_cp = allocator_->EncodeBlitCommand<wmtcmd_blit_copy_from_texture_to_texture>();',
    `        if (((src_format.Flag | dst_format.Flag) & MTL_DXGI_FORMAT_BC) && src->pixelFormat() != dst->pixelFormat() &&
            src_format.BlockSize && src_format.BlockSize == dst_format.BlockSize && src->sampleCount() <= 1 &&
            dst->sampleCount() <= 1) {
          const bool src_bc = src_format.Flag & MTL_DXGI_FORMAT_BC, dst_bc = dst_format.Flag & MTL_DXGI_FORMAT_BC;
          const uint32_t width = src_box.right - src_box.left, height = src_box.bottom - src_box.top;
          const uint32_t depth = src_box.back - src_box.front;
          const uint32_t blocks_x = src_bc ? (width + 3) / 4 : width, blocks_y = src_bc ? (height + 3) / 4 : height;
          WMTSize dst_size = {blocks_x, blocks_y, depth};
          if (dst_bc) {
            // Texels, ending at the mip edge when the level is not a whole number of blocks.
            const D3D12_BOX extent = GetResourceExtent(dst_desc, dst_level);
            dst_size.width = std::min<uint32_t>(blocks_x * 4, extent.right > DstX ? extent.right - DstX : 0);
            dst_size.height = std::min<uint32_t>(blocks_y * 4, extent.bottom > DstY ? extent.bottom - DstY : 0);
            if (!dst_size.width || !dst_size.height)
              return;
          }
          const uint64_t bytes_per_row = align(uint64_t(blocks_x) * src_format.BlockSize, 256);
          const uint64_t bytes_per_image = bytes_per_row * blocks_y;
          auto [temp_buffer, temp_buffer_offset] = allocator_->AllocateTempBuffer(bytes_per_image * depth, 256);

          auto &cmd_to_tmp = allocator_->EncodeBlitCommand<wmtcmd_blit_copy_from_texture_to_buffer_withblitoption>();
          cmd_to_tmp.type = WMTBlitCommandCopyFromTextureToBufferWithBlitOption;
          cmd_to_tmp.src = src->current()->texture();
          cmd_to_tmp.level = src_level;
          cmd_to_tmp.slice = src_slice;
          cmd_to_tmp.origin = {src_box.left, src_box.top, src_box.front};
          cmd_to_tmp.size = {width, height, depth};
          cmd_to_tmp.dst = temp_buffer;
          cmd_to_tmp.offset = temp_buffer_offset;
          cmd_to_tmp.bytes_per_row = bytes_per_row;
          cmd_to_tmp.bytes_per_image = depth > 1 ? bytes_per_image : 0;
          cmd_to_tmp.options = WMTBlitOptionNone;

          auto &cmd_to_tex = allocator_->EncodeBlitCommand<wmtcmd_blit_copy_from_buffer_to_texture_withblitoption>();
          cmd_to_tex.type = WMTBlitCommandCopyFromBufferToTextureWithBlitOption;
          cmd_to_tex.src = temp_buffer;
          cmd_to_tex.src_offset = temp_buffer_offset;
          cmd_to_tex.bytes_per_row = bytes_per_row;
          cmd_to_tex.bytes_per_image = depth > 1 ? bytes_per_image : 0;
          cmd_to_tex.size = dst_size;
          cmd_to_tex.dst = dst->current()->texture();
          cmd_to_tex.level = dst_level;
          cmd_to_tex.slice = dst_slice;
          cmd_to_tex.origin = {DstX, DstY, DstZ};
          cmd_to_tex.options = WMTBlitOptionNone;
          return;
        }

        auto &cmd_cp = allocator_->EncodeBlitCommand<wmtcmd_blit_copy_from_texture_to_texture>();`);
}

// Queue shutdown wakes the encode and finish threads until both have left their loops. A single
// notify can be lost, and at destruction no later chunk would wake a sleeping thread, so the game
// never exits.
function queueShutdown(root) {
  const file = 'src/dxmt/dxmt_command_queue.cpp';
  edit(root, file, `  ready_for_encode++;
  ready_for_encode.notify_one();
  ready_for_commit++;
  ready_for_commit.notify_one();
  SharedEventListener_destroy(shared_event_listener);
  encodeThread.join();`, `  ready_for_encode++;
  ready_for_commit++;
  SharedEventListener_destroy(shared_event_listener);
  while (!encode_exited.load() || !finish_exited.load()) {
    ready_for_encode.notify_all();
    ready_for_commit.notify_all();
    if (!encode_exited.load() || !finish_exited.load())
      Sleep(1);
  }
  encodeThread.join();`);
  edit(root, file, `  TRACE("encoder thread gracefully terminates");
#endif
  return 0;`, `  TRACE("encoder thread gracefully terminates");
#endif
  encode_exited.store(true);
  return 0;`);
  edit(root, file, `  TRACE("finishing thread gracefully terminates");
  return 0;`, `  TRACE("finishing thread gracefully terminates");
  finish_exited.store(true);
  return 0;`);
  edit(root, 'src/dxmt/dxmt_command_queue.hpp', '  std::atomic_bool stopped;\n', `  std::atomic_bool stopped;
  std::atomic_bool encode_exited = false;
  std::atomic_bool finish_exited = false;
`);
}

export function applyCompatibilityOverlay(root) {
  tenBitLayer(root);
  commandList4(root);
  pipelineLibraries(root);
  queueClock(root);
  compressedCopies(root);
  queueShutdown(root);
}
