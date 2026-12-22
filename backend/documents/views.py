import logging

import requests
from django.conf import settings
from rest_framework import viewsets, filters, status
from rest_framework.decorators import action
from rest_framework.response import Response
from django_filters.rest_framework import DjangoFilterBackend
from cases.models import Case
from .models import Document, DocumentCategory, DocumentVersion, DocumentShare
from .serializers import (
    DocumentSerializer, DocumentUploadSerializer,
    DocumentCategorySerializer, DocumentVersionSerializer, DocumentShareSerializer
)

logger = logging.getLogger(__name__)

# What the rag-backend can turn into searchable text.
INGEST_TYPES = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
}


def ingest_document(document: Document) -> str | None:
    """
    Send an uploaded PDF, image or text file to the rag-backend app-server so it gets embedded
    into the local vector store and becomes chattable. Best-effort: a
    failure does not fail the upload; it leaves is_indexed=False and returns
    the reason (None on success) so the UI can show it and offer a retry.
    The rag-backend replaces any earlier chunks for the document, so retrying is safe.
    """
    content_type = INGEST_TYPES.get(document.file_extension.lower())
    if not content_type:
        return f'Unsupported file type: {document.file_extension or "unknown"}'
    try:
        with document.file.open('rb') as f:
            response = requests.post(
                f'{settings.RAG_APP_SERVER_URL}/ingest',
                files={'file': (document.file.name, f, content_type)},
                data={
                    'case': str(document.case_id),
                    'document': str(document.id),
                    'title': document.title,
                },
                timeout=300,  # reading an image on CPU can take minutes
            )
        if not response.ok:
            try:
                detail = response.json().get('error')
            except ValueError:
                detail = None
            return detail or f'RAG server returned {response.status_code}'
        document.is_indexed = True
        document.save(update_fields=['is_indexed'])
        return None
    except requests.ConnectionError:
        return 'RAG server is not reachable'
    except Exception as e:
        logger.exception('Failed to ingest document %s into rag-backend', document.id)
        return str(e)


class DocumentCategoryViewSet(viewsets.ModelViewSet):
    """
    ViewSet for managing document categories.
    """
    queryset = DocumentCategory.objects.all()
    serializer_class = DocumentCategorySerializer


class DocumentViewSet(viewsets.ModelViewSet):
    """
    ViewSet for managing case documents.
    """
    queryset = Document.objects.all()
    filter_backends = [DjangoFilterBackend, filters.SearchFilter, filters.OrderingFilter]
    filterset_fields = ['case', 'document_type', 'category', 'is_confidential']
    search_fields = ['title', 'description', 'tags']
    ordering_fields = ['created_at', 'updated_at', 'title']
    ordering = ['-created_at']

    def get_serializer_class(self):
        if self.action == 'create':
            return DocumentUploadSerializer
        return DocumentSerializer

    def create(self, request, *args, **kwargs):
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        # Every upload goes into one catch-all "case" so the model/vector metadata stay unchanged.
        library, _ = Case.objects.get_or_create(
            case_number='LIBRARY',
            defaults={'title': 'Library', 'description': 'All uploaded documents', 'client_name': '-'},
        )
        document = serializer.save(case=library)
        error = ingest_document(document)
        document.refresh_from_db()
        data = {**DocumentSerializer(document, context=self.get_serializer_context()).data, 'ingest_error': error}
        return Response(data, status=status.HTTP_201_CREATED)

    def perform_destroy(self, instance):
        # Drop the vectors first so chat can't keep answering from a removed document; if the
        # rag server is down this raises and the document is left intact (user can retry).
        if instance.is_indexed:
            requests.delete(f'{settings.RAG_APP_SERVER_URL}/documents/{instance.id}', timeout=30).raise_for_status()
        instance.file.delete(save=False)
        instance.delete()

    @action(detail=True, methods=['post'])
    def reindex(self, request, pk=None):
        """Retry ingesting a document into the RAG vector store."""
        document = self.get_object()
        error = ingest_document(document)
        document.refresh_from_db()
        return Response({**DocumentSerializer(document, context=self.get_serializer_context()).data, 'ingest_error': error})


class DocumentVersionViewSet(viewsets.ModelViewSet):
    """
    ViewSet for managing document versions.
    """
    queryset = DocumentVersion.objects.all()
    serializer_class = DocumentVersionSerializer
    filter_backends = [DjangoFilterBackend]
    filterset_fields = ['document']

    def perform_create(self, serializer):
        serializer.save()


class DocumentShareViewSet(viewsets.ModelViewSet):
    """
    ViewSet for managing document shares.
    """
    queryset = DocumentShare.objects.all()
    serializer_class = DocumentShareSerializer
    filter_backends = [DjangoFilterBackend]
    filterset_fields = ['document', 'shared_with']

    def perform_create(self, serializer):
        serializer.save()
