import apiClient from './apiService'
import { API_ENDPOINTS, BASE_URL } from '../constants/api'

export const fileService = {
  /* Get all files metadata for an employee (no binary) */
  getByEmployee: (empId) =>
    apiClient
      .get(API_ENDPOINTS.GET_FILES_BY_EMPLOYEE, { params: { Empid: empId } })
      .then((r) => r.data),

  /* Get all files list by empId — uses new list endpoint */
  getFilesList: (empId) =>
    apiClient.get(`/viewpdf/list/${empId}`).then((r) => r.data),

  /* Upload file */
  upload: (empId, file) => {
    const form = new FormData();
    form.append("employeeId", empId);
    form.append("file", file);
    return apiClient
      .post(API_ENDPOINTS.UPLOAD_FILE, form, {
        headers: { "Content-Type": "multipart/form-data" },
      })
      .then((r) => r.data);
  },

  /* View a specific file by MongoDB _id — opens directly from backend (shows correct filename) */
  // viewPdf: (fileId) => {
  //   window.open(`${BASE_URL}/viewpdf/${fileId}`, '_blank')
  // },

  /* Download a specific file by MongoDB _id */
  download: async (fileId, fileName) => {
    const res = await apiClient.get(`/files/download/${fileId}`, {
      responseType: 'blob',
      timeout: 120000,
    })
    const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }))
    const a = document.createElement('a')
    a.href = url
    a.download = fileName || 'document.pdf'
    document.body.appendChild(a); a.click(); a.remove()
    window.URL.revokeObjectURL(url)
  },

  viewPdf: async (id) => {
    // Open the tab immediately (inside the click) so popup blockers allow it
    const tab = window.open("", "_blank");
    try {
      const res = await apiClient.get(API_ENDPOINTS.VIEW_FILE(id), {
        responseType: "blob",
      });
      const blob = new Blob([res.data], {
        type: res.data.type || "application/pdf",
      });
      const url = URL.createObjectURL(blob);
      if (tab) tab.location.href = url;
      else window.open(url, "_blank");
      setTimeout(() => URL.revokeObjectURL(url), 60000); // free the memory later
    } catch (err) {
      tab?.close();
      throw err; // the dashboard already shows "Failed to open file"
    }
  },

  deleteFile: (fileId) =>
    apiClient.delete(`/files/delete/${fileId}`).then((r) => r.data),
};


