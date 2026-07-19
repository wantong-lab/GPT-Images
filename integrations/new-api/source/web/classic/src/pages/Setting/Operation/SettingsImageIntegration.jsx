/*
Copyright (C) 2025 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import React, { useContext, useEffect, useState } from 'react';
import { Button, Card, Form, Switch, Typography } from '@douyinfe/semi-ui';
import { useTranslation } from 'react-i18next';
import { API, showError, showSuccess } from '../../../helpers';
import { StatusContext } from '../../../context/Status';
import {
  buildImageIntegrationSettingsPayload,
  canConfigureImageIntegration,
  readStoredUserRole,
  serializeImageGenerationSidebarStatus,
} from '../../../helpers/imageIntegration';

const { Text } = Typography;

export default function SettingsImageIntegration() {
  const { t } = useTranslation();
  const [statusState, statusDispatch] = useContext(StatusContext);
  const [loading, setLoading] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [publicUrl, setPublicUrl] = useState('');
  const [currentRevision, setCurrentRevision] = useState(0);
  const [candidateVersion, setCandidateVersion] = useState(0);
  const [candidatePhase, setCandidatePhase] = useState('none');
  const [webServiceKey, setWebServiceKey] = useState('');
  const [workerServiceKey, setWorkerServiceKey] = useState('');
  const canConfigure = canConfigureImageIntegration(readStoredUserRole());

  const loadSettings = async () => {
    setLoading(true);
    try {
      const res = await API.get('/api/image-integration/settings');
      const data = res.data || {};
      setEnabled(data.image_generation_enabled === true);
      setPublicUrl(data.image_generation_public_url || '');
      setCurrentRevision(data.current_revision || 0);
      setCandidateVersion(data.candidate_version || 0);
      setCandidatePhase(data.candidate_phase || 'none');
    } catch {
      showError(t('加载失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (canConfigure) loadSettings();
  }, [canConfigure]);

  const onSubmit = async () => {
    const needsKeys =
      currentRevision === 0 &&
      candidatePhase !== 'prepared' &&
      candidatePhase !== 'committed';
    const payload = buildImageIntegrationSettingsPayload(
      enabled,
      publicUrl,
      currentRevision,
      candidateVersion,
      needsKeys ? { web: webServiceKey, worker: workerServiceKey } : undefined,
    );
    if (!payload) {
      showError(t('请输入有效的HTTPS地址'));
      return;
    }
    setLoading(true);
    try {
      const res = await API.put('/api/image-integration/settings', payload);
      if (!res.data || res.data.success === false) {
        showError(res.data?.message || t('保存失败'));
        return;
      }
      const nextEnabled = res.data.image_generation_enabled === true;
      const nextUrl =
        res.data.image_generation_public_url ||
        payload.image_generation_public_url;
      setEnabled(nextEnabled);
      setPublicUrl(nextUrl);
      setCurrentRevision(res.data.current_revision || 0);
      setCandidateVersion(res.data.candidate_version || 0);
      setCandidatePhase(res.data.candidate_phase || 'none');
      setWebServiceKey('');
      setWorkerServiceKey('');
      statusDispatch({
        type: 'set',
        payload: {
          ...statusState.status,
          SidebarModulesAdmin: serializeImageGenerationSidebarStatus(
            statusState?.status?.SidebarModulesAdmin,
            nextEnabled,
          ),
        },
      });
      showSuccess(t('保存成功'));
    } catch {
      showError(t('保存失败，请重试'));
    } finally {
      setLoading(false);
    }
  };

  if (!canConfigure) return null;

  return (
    <Card style={{ marginTop: '10px' }}>
      <Form.Section
        text={t('图像生成')}
        extraText={t('仅超级管理员可配置文生图入口和Svelte地址')}
      >
        <Switch
          checked={enabled}
          onChange={setEnabled}
          disabled={loading}
          style={{ marginBottom: '12px' }}
        />
        <Text>{t('启用图像生成')}</Text>
        {enabled && (
          <>
            <Form.Input
              field='image_generation_public_url'
              label={t('Svelte公网地址')}
              value={publicUrl}
              onChange={(value) => setPublicUrl(value)}
              placeholder='https://images.example.com'
              disabled={loading}
              extraText={
                <Text type='tertiary' size='small'>
                  {t('必须是HTTPS origin，不包含路径、查询参数或片段')}
                </Text>
              }
            />
            {currentRevision === 0 &&
              candidatePhase !== 'prepared' &&
              candidatePhase !== 'committed' && (
                <>
                  <Form.Input
                    field='web_service_key'
                    label={t('Web服务密钥')}
                    type='password'
                    value={webServiceKey}
                    onChange={setWebServiceKey}
                    disabled={loading}
                  />
                  <Form.Input
                    field='worker_service_key'
                    label={t('Worker服务密钥')}
                    type='password'
                    value={workerServiceKey}
                    onChange={setWorkerServiceKey}
                    disabled={loading}
                  />
                </>
              )}
          </>
        )}
        <Button
          theme='solid'
          type='primary'
          onClick={onSubmit}
          loading={loading}
        >
          {t('保存')}
        </Button>
      </Form.Section>
    </Card>
  );
}
